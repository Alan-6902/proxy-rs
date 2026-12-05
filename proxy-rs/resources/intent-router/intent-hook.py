#!/usr/bin/env python3
"""Proxy RS 意图路由 hook：用户提交消息时向本机服务要一条执行建议，注入给主 agent。

用法：
  intent-hook.py <claude|codex|cursor|kiro>     提交消息前要建议（各宿主的提交前 hook）
    - claude / codex：UserPromptSubmit，输出 hookSpecificOutput.additionalContext
    - cursor：beforeSubmitPrompt，输出 {"continue": true, "additional_context": ...}
    - kiro：userPromptSubmit，stdout 纯文本即追加的上下文
  intent-hook.py post claude                   Claude Code PostToolUse：自动记下先问的选择和派发的 dispatch
  intent-hook.py feedback <建议编号> <self|agent> [--model <模型>]   主 agent 回报用户的选择
  intent-hook.py propose <提案文件> [--tag <进化编号>]               进化 worker 提交改写后的意图表

提交前与 PostToolUse 两种 hook 的任何故障都静默放行，绝不挡住会话。
设置环境变量 PROXY_RS_INTENT_ROUTER=0 可临时关闭；PROXY_RS_INTENT_DEBUG=1 把故障写到 stderr。
"""

import json
import os
import re
import sys
import urllib.error
import urllib.request

HOME_DIR = os.path.join(os.path.expanduser("~"), ".local", "share", "proxy-rs", "intent-router")
TOKEN_FILE = os.path.join(HOME_DIR, "token")
ENDPOINT_FILE = os.path.join(HOME_DIR, "endpoint.json")
TOKEN_HEADER = "x-intent-token"
ROUTE_PATH = "/v1/route"
FEEDBACK_PATH = "/v1/feedback"
PROPOSAL_PATH = "/v1/proposal"
COMMAND_TIMEOUT_MS = 5000
DEFAULT_PORT = 12895
DEFAULT_TIMEOUT_MS = 7500
# 服务端请求体上限是 64 KiB；中文按 3 字节算，留足余量
PROMPT_CHARS = 16000
# 随消息带上的上一轮助手回复末尾字数（与服务端 INTENT_ROUTE_CONTEXT_CHARS 一致）
CONTEXT_CHARS = 500
# 只读会话记录的末尾这么多字节，长会话也不拖慢提交
TRANSCRIPT_TAIL_BYTES = 512 * 1024
HOSTS = ("claude", "codex", "cursor", "kiro")
PROMPT_KEYS = ("prompt", "user_prompt", "userPrompt", "message")
ORCA_TERMINAL_KEY = "ORCA_TERMINAL_HANDLE"
ORCA_ENV_KEYS = (ORCA_TERMINAL_KEY, "ORCA_PANE_KEY", "ORCA_AGENT_PANE")
SESSION_KEYS = ("session_id", "sessionId", "conversation_id", "conversationId")
TAG_PATTERN = re.compile(r"\[ir:([a-z0-9]{6,16})\]")
DISPATCH_PATTERN = re.compile(r"\bctx_[A-Za-z0-9]+\b")
TASK_PATTERN = re.compile(r"\btask_[A-Za-z0-9]+\b")


def debug(message):
    if os.environ.get("PROXY_RS_INTENT_DEBUG") == "1":
        print(f"[intent-hook] {message}", file=sys.stderr)


def render(host, text):
    """各宿主要求的输出格式；text 为空表示不注入。"""
    if host in ("claude", "codex"):
        if not text:
            return "{}"
        return json.dumps(
            {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": text}},
            ensure_ascii=False,
        )
    if host == "cursor":
        payload = {"continue": True}
        if text:
            payload["additional_context"] = text
        return json.dumps(payload, ensure_ascii=False)
    return text  # kiro：纯文本


def read_event():
    try:
        raw = sys.stdin.read()
        return json.loads(raw) if raw.strip() else {}
    except (ValueError, OSError):
        return {}


def extract_prompt(event):
    for key in PROMPT_KEYS:
        value = event.get(key) if isinstance(event, dict) else None
        if isinstance(value, str):
            return value
    return ""


def read_endpoint():
    port, timeout_ms = DEFAULT_PORT, DEFAULT_TIMEOUT_MS
    try:
        with open(ENDPOINT_FILE, encoding="utf-8") as handle:
            data = json.load(handle)
        port = int(data.get("port", port))
        timeout_ms = int(data.get("hookTimeoutMs", timeout_ms))
    except (OSError, ValueError, TypeError):
        pass
    return port, timeout_ms


def read_token():
    try:
        with open(TOKEN_FILE, encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return ""


def post_json(path, payload, timeout_ms):
    token = read_token()
    if not token:
        raise OSError("令牌不存在，Proxy RS 可能没启动过")
    port, _ = read_endpoint()
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers={"content-type": "application/json", TOKEN_HEADER: token},
    )
    # 本机地址不走任何代理（宿主可能带着 HTTP(S)_PROXY）
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=max(timeout_ms, 500) / 1000) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            detail = json.loads(error.read().decode("utf-8")).get("error")
        except (ValueError, OSError, AttributeError):
            detail = None
        raise OSError(f"HTTP {error.code}：{detail or error.reason}") from error


def session_of(event):
    for key in SESSION_KEYS:
        value = event.get(key) if isinstance(event, dict) else None
        if isinstance(value, str) and value:
            return value
    return ""


def assistant_text(entry):
    """会话记录里一行助手消息的文字；Claude Code 与 Codex 两种格式，其余返回 None。"""
    if not isinstance(entry, dict):
        return None
    if entry.get("type") == "assistant":  # Claude Code
        content = (entry.get("message") or {}).get("content")
    else:  # Codex rollout：response_item / message / assistant
        payload = entry.get("payload") if entry.get("type") == "response_item" else None
        if not isinstance(payload, dict) or payload.get("type") != "message" or payload.get("role") != "assistant":
            return None
        content = payload.get("content")
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return None
    texts = [b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") in ("text", "output_text")]
    return "\n".join(t for t in texts if t)


def previous_reply(event):
    """上一轮助手回复的末尾；读不到会话记录返回 None，会话还没有助手回复返回空串。"""
    path = event.get("transcript_path") if isinstance(event, dict) else None
    if not isinstance(path, str) or not path:
        return None
    try:
        with open(path, "rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            handle.seek(max(0, size - TRANSCRIPT_TAIL_BYTES))
            lines = handle.read().decode("utf-8", errors="replace").splitlines()
    except OSError:
        return None
    if size > TRANSCRIPT_TAIL_BYTES:
        lines = lines[1:]  # 第一行可能被截断
    for line in reversed(lines):
        try:
            text = assistant_text(json.loads(line))
        except ValueError:
            continue
        if text and text.strip():
            return text.strip()[-CONTEXT_CHARS:]
    return ""


def request_advice(host, event):
    prompt = extract_prompt(event)
    if not prompt.strip():
        return ""
    if not read_token():
        debug("令牌不存在，Proxy RS 可能没启动过")
        return ""
    _, timeout_ms = read_endpoint()
    payload = {
        "prompt": prompt[:PROMPT_CHARS],
        "host": host,
        "inOrca": any(os.environ.get(key) for key in ORCA_ENV_KEYS),
        "cwd": event.get("cwd") if isinstance(event.get("cwd"), str) else os.getcwd(),
    }
    session = session_of(event)
    if session:
        payload["session"] = session
    # Orca 终端：服务端靠它把之后派出的 Orca 任务对回这条消息
    terminal = os.environ.get(ORCA_TERMINAL_KEY)
    if terminal:
        payload["terminal"] = terminal
    context = previous_reply(event)
    if context is not None:
        payload["context"] = context
    data = post_json(ROUTE_PATH, payload, timeout_ms)
    advice = data.get("advice") if isinstance(data, dict) else None
    if not advice:
        debug(f"未注入：skip={data.get('skip')} error={data.get('error')}")
        return ""
    text = advice.get("text")
    return text if isinstance(text, str) else ""


CHOICE_ALIASES = (
    (re.compile(r"自己|self", re.I), "self"),
    (re.compile(r"agy|antigravity|gemini", re.I), "antigravity"),
    (re.compile(r"codex|gpt", re.I), "codex"),
    (re.compile(r"claude", re.I), "claude"),
    (re.compile(r"cursor", re.I), "cursor"),
)


def choice_of(label):
    for pattern, choice in CHOICE_ALIASES:
        if pattern.search(label or ""):
            return choice
    return ""


def find_answers(value):
    """在 AskUserQuestion 的返回里找 {问题: 选项} 映射，兼容对象和纯文本两种形态。"""
    if isinstance(value, dict):
        answers = value.get("answers")
        if isinstance(answers, dict):
            return {str(k): str(v) for k, v in answers.items()}
        for item in value.values():
            found = find_answers(item)
            if found:
                return found
    if isinstance(value, list):
        for item in value:
            found = find_answers(item)
            if found:
                return found
    if isinstance(value, str):
        pairs = re.findall(r'"([^"]+)"="([^"]*)"', value)
        if pairs:
            return dict(pairs)
    return {}


def handle_post_tool(event):
    """PostToolUse：只处理带 [ir:<编号>] 的询问和派发，其余工具调用原样放过。"""
    tool = event.get("tool_name")
    tool_input = event.get("tool_input") if isinstance(event.get("tool_input"), dict) else {}
    response = event.get("tool_response")
    if tool == "AskUserQuestion":
        answers = find_answers(response)
        for question in tool_input.get("questions") or []:
            text = question.get("question") if isinstance(question, dict) else ""
            match = TAG_PATTERN.search(text or "")
            if not match:
                continue
            choice = choice_of(answers.get(text, ""))
            if choice:
                post_json(FEEDBACK_PATH, {"id": match.group(1), "kind": "answer", "choice": choice, "source": "hook"}, COMMAND_TIMEOUT_MS)
        return
    if tool == "Bash":
        command = tool_input.get("command") or ""
        match = TAG_PATTERN.search(command)
        if "worker-start" not in command or not match:
            return
        output = json.dumps(response, ensure_ascii=False) if not isinstance(response, str) else response
        payload = {"id": match.group(1), "kind": "dispatched", "source": "hook"}
        dispatch = DISPATCH_PATTERN.search(output)
        task = TASK_PATTERN.search(output)
        if dispatch:
            payload["dispatchId"] = dispatch.group(0)
        if task:
            payload["taskId"] = task.group(0)
        if dispatch or task:
            post_json(FEEDBACK_PATH, payload, COMMAND_TIMEOUT_MS)


def option(args, name):
    if name in args:
        index = args.index(name)
        if index + 1 < len(args):
            return args[index + 1]
    return None


def command_feedback(args):
    if len(args) < 2:
        print("用法：intent-hook.py feedback <建议编号> <self|antigravity|codex|claude|cursor> [--model <模型>]", file=sys.stderr)
        return 2
    payload = {"id": args[0], "kind": "answer", "choice": args[1], "source": "command"}
    model = option(args, "--model")
    if model:
        payload["model"] = model
    post_json(FEEDBACK_PATH, payload, COMMAND_TIMEOUT_MS)
    print(f"已记录：建议 {args[0]} → {args[1]}")
    return 0


def command_propose(args):
    if not args:
        print("用法：intent-hook.py propose <提案文件> [--tag <进化编号>]", file=sys.stderr)
        return 2
    with open(args[0], encoding="utf-8") as handle:
        proposal = json.load(handle)
    if not isinstance(proposal, dict):
        print("提案文件必须是 JSON 对象：{\"summary\": ..., \"intents\": [...]}", file=sys.stderr)
        return 2
    payload = {"summary": proposal.get("summary", ""), "intents": proposal.get("intents")}
    tag = option(args, "--tag")
    if tag:
        payload["tag"] = tag
    result = post_json(PROPOSAL_PATH, payload, COMMAND_TIMEOUT_MS)
    if result.get("status") == "applied":
        print(f"已提交提案 {result.get('proposalId')}（{result.get('intents')} 类意图），已直接生效，改动 {result.get('changed')} 类；可在 Proxy RS 进化台账回滚")
    else:
        print(f"已提交提案 {result.get('proposalId')}，与现有意图表没有差异，已舍弃")
    return 0


def run_command(name, args):
    """主 agent / worker 主动调用的子命令：失败要明确报错，便于对方修正后重试。"""
    try:
        return command_feedback(args) if name == "feedback" else command_propose(args)
    except (OSError, ValueError, urllib.error.URLError) as error:
        print(f"失败：{error}", file=sys.stderr)
        return 1


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode in ("feedback", "propose"):
        sys.exit(run_command(mode, sys.argv[2:]))
    if mode == "post":
        event = read_event()
        if os.environ.get("PROXY_RS_INTENT_ROUTER") != "0" and isinstance(event, dict):
            try:
                handle_post_tool(event)
            except Exception as error:  # noqa: BLE001 — hook 自身故障永远不能挡住会话
                debug(f"PostToolUse 处理失败：{error}")
        return
    host = mode
    if host not in HOSTS:
        debug(f"未知宿主参数：{host!r}")
        return
    event = read_event()
    text = ""
    if os.environ.get("PROXY_RS_INTENT_ROUTER") != "0":
        try:
            text = request_advice(host, event if isinstance(event, dict) else {})
        except (urllib.error.URLError, OSError, ValueError) as error:
            debug(f"请求失败：{error}")
        except Exception as error:  # noqa: BLE001 — hook 自身故障永远不能挡住会话
            debug(f"未知故障：{error}")
    output = render(host, text)
    if output:  # kiro 没有建议时什么都不输出，避免注入空行
        print(output)


if __name__ == "__main__":
    main()
