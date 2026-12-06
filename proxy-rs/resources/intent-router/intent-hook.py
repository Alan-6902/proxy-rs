#!/usr/bin/env python3
"""Proxy RS 意图路由 hook：用户提交消息时向本机服务要一条执行建议，并回收决策与 Orca 派发回执。

用法：
  intent-hook.py <claude|codex|cursor|kiro>     提交消息前要建议/记录（各宿主的提交前 hook）
    - claude / codex：UserPromptSubmit，输出 hookSpecificOutput.additionalContext
    - cursor：beforeSubmitPrompt，输出 {"continue": true, "additional_context": ...}
    - kiro：userPromptSubmit，stdout 纯文本即追加的上下文
  intent-hook.py post [claude|codex|cursor|kiro] PostToolUse：自动回收先问选择与 Orca worker-start / send 续发回执（无需 [ir:id] 也可经原生 session 关联）
  intent-hook.py feedback <建议编号> <self|agent> [--model <模型>]   主 agent 回报用户的选择
  intent-hook.py decision <self|dispatch|follow_up|unknown> [--id <事件>] [--session <会话>] [--agent <执行者>] [--model <模型>] [--policy <策略id>] [--task <taskId>] [--dispatch <dispatchId>] [--follow-up-of <dispatchId>] [--reason <简短理由>]
  intent-hook.py correct <事件编号> <self|dispatch|follow_up|unknown> [--delivery <结果>] [--context <标签1,标签2>] [--context-note <说明>] [--sample-source <business|probe|maintenance|unknown>] [--agent <执行者>] [--counter-prompt <反例摘要>] [--counter-action <self|dispatch|follow_up>] [--note <备注>]
  intent-hook.py propose <提案文件> [--tag <进化编号>] [--base-version <策略版本>]  进化 worker 提交候选增量/意图表

提交前与 PostToolUse 两种 hook 的任何故障都静默放行，绝不挡住会话。
设置环境变量 PROXY_RS_INTENT_ROUTER=0 可临时关闭；PROXY_RS_INTENT_DEBUG=1 把故障写到 stderr。
"""

import json
import os
import re
import shlex
import sys
import urllib.error
import urllib.request

HOME_DIR = os.path.join(os.path.expanduser("~"), ".local", "share", "proxy-rs", "intent-router")
TOKEN_FILE = os.path.join(HOME_DIR, "token")
ENDPOINT_FILE = os.path.join(HOME_DIR, "endpoint.json")
TOKEN_HEADER = "x-intent-token"
ROUTE_PATH = "/v1/route"
FEEDBACK_PATH = "/v1/feedback"
DECISION_PATH = "/v1/decision"
CASE_PATH = "/v1/case"
PROPOSAL_PATH = "/v1/proposal"
COMMAND_TIMEOUT_MS = 5000
# 提案会等待整组离线评估；给服务端 90 秒评估预算留出回传时间。
PROPOSAL_TIMEOUT_MS = 100_000
DEFAULT_PORT = 12895
DEFAULT_TIMEOUT_MS = 7500
# 服务端请求体上限是 64 KiB；中文按 3 字节算，留足余量
PROMPT_CHARS = 16000
# 随消息带上的上一轮助手回复末尾字数（与服务端 INTENT_ROUTE_CONTEXT_CHARS 一致）
CONTEXT_CHARS = 500
# 只读会话记录的末尾这么多字节，长会话也不拖慢提交（不扫描家目录，不读 thinking 块）
TRANSCRIPT_TAIL_BYTES = 512 * 1024
HOSTS = ("claude", "codex", "cursor", "kiro")
PROMPT_KEYS = ("prompt", "user_prompt", "userPrompt", "message")
ORCA_TERMINAL_KEY = "ORCA_TERMINAL_HANDLE"
ORCA_PANE_KEYS = ("ORCA_PANE_KEY", "ORCA_AGENT_PANE")
ORCA_RUN_KEY = "ORCA_RUN_ID"
ORCA_ENV_KEYS = (ORCA_TERMINAL_KEY, *ORCA_PANE_KEYS, ORCA_RUN_KEY, "ORCA_SESSION_ID")
SESSION_KEYS = ("session_id", "sessionId", "conversation_id", "conversationId")
SHELL_TOOLS = ("Bash", "bash", "run_command", "exec_command", "shell", "Shell", "terminal")
ASK_TOOLS = ("AskUserQuestion", "ask_question", "request_user_input")
TAG_PATTERN = re.compile(r"\[ir:([a-z0-9]{6,16})\]")
DISPATCH_PATTERN = re.compile(r"\bctx_[A-Za-z0-9_-]+\b")
TASK_PATTERN = re.compile(r"\btask_[A-Za-z0-9_-]+\b")
ORCA_WORKER_START_RE = re.compile(r"\borca(?:-[a-z]+)?\s+orchestration\s+worker-start\b")
ORCA_SEND_DISPATCH_RE = re.compile(r"\borca(?:-[a-z]+)?\s+orchestration\s+send\b")
DISPATCH_TARGET_RE = re.compile(r"--to(?:=|\s+)['\"]?dispatch:(ctx_[A-Za-z0-9_-]+)['\"]?")
DELIVERY_VALUES = ("follow_up", "reopened", "started_fresh")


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
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def orca_pane_env():
    for key in ORCA_PANE_KEYS:
        val = os.environ.get(key)
        if val and val.strip():
            return val.strip()
    return ""


def assistant_text(entry):
    """会话记录里一行助手消息的可见文字（忽略 thinking / reasoning 块）；其余返回 None。"""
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
    """上一轮助手回复的末尾；只读宿主事件里明确传入的当前 transcript_path 末尾，绝不扫描家目录。"""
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
    terminal = os.environ.get(ORCA_TERMINAL_KEY)
    if terminal:
        payload["terminal"] = terminal
    pane = orca_pane_env()
    if pane:
        payload["pane"] = pane
    orca_run = os.environ.get(ORCA_RUN_KEY)
    if orca_run:
        payload["orcaRunId"] = orca_run
    sample_source = os.environ.get("PROXY_RS_INTENT_SAMPLE_SOURCE", "").strip()
    if sample_source in ("business", "probe", "maintenance", "unknown"):
        payload["sampleSource"] = sample_source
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


def parse_cli_flags(command):
    """从 shell 命令中安全提取常见 Orca 参数，只取实际存在的字段。"""
    flags = {}
    try:
        tokens = shlex.split(command)
    except ValueError:
        tokens = command.split()
    wanted = ("--agent", "--model", "--effort", "--task-title", "--retry-of", "--to", "--subject")
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        for key in wanted:
            if tok == key and i + 1 < len(tokens):
                flags[key] = tokens[i + 1]
                i += 1
                break
            if tok.startswith(f"{key}="):
                flags[key] = tok[len(key) + 1 :]
                break
        i += 1
    return flags


def extract_response_text(response):
    if isinstance(response, str):
        return response
    if isinstance(response, dict):
        shell_keys = ("stdout", "output", "stderr", "text", "content")
        if any(key in response for key in shell_keys):
            parts = [
                response[key]
                for key in shell_keys
                if isinstance(response.get(key), str) and response[key]
            ]
            return "\n".join(parts)
    try:
        return json.dumps(response, ensure_ascii=False)
    except TypeError:
        return str(response or "")


ORCA_SUCCESS_STATUSES = ("ready", "sent", "delivered", "reopened", "dispatched", "started", "ok", "succeeded")
ORCA_ERROR_RE = re.compile(
    r"\b(?:error|failed|failure|unconfirmed|unavailable|denied|not\s+found|refused|rejected|invalid|cannot|could\s+not|unable\s+to|timed\s*out|timeout|closed|aborted|inactive|forbidden|unauthorized|expired|exception|traceback|panic)\b",
    re.I,
)
ORCA_HUMAN_SUCCESS_RE = re.compile(
    r"\b(?:ready|dispatched|started|sent|delivered|reopened|created|queued)\b",
    re.I,
)


def iter_json_objects(text):
    """用标准 JSONDecoder 扫描文本中全部顶层 JSON 对象，避免跨对象贪婪匹配。"""
    decoder = json.JSONDecoder()
    idx = 0
    length = len(text)
    found = []
    while idx < length:
        brace = text.find("{", idx)
        if brace < 0:
            break
        try:
            obj, end = decoder.raw_decode(text, brace)
        except ValueError:
            idx = brace + 1
            continue
        if isinstance(obj, dict):
            found.append(obj)
        idx = end
    return found


def has_explicit_tool_error(response):
    if not isinstance(response, dict):
        return False
    if response.get("is_error") is True or response.get("ok") is False:
        return True
    for key in ("exit_code", "exitCode", "returncode", "code"):
        val = response.get(key)
        if isinstance(val, int) and not isinstance(val, bool) and val != 0:
            return True
    return False


def parse_orca_receipt(response, is_follow_up=False, follow_up_of=None):
    """严格解析 Orca CLI 原生回执，区分 succeeded / failed / incomplete，绝不从错误文本伪造成功 ID。"""
    text = extract_response_text(response)
    explicit_error = has_explicit_tool_error(response)
    objs = iter_json_objects(text)

    # 优先取最后一个含 Orca 响应特征的 JSON 对象
    orca_obj = None
    for obj in reversed(objs):
        if any(
            key in obj
            for key in (
                "ok",
                "result",
                "error",
                "outcome",
                "failedStage",
                "failed_stage",
                "taskId",
                "task_id",
                "newTaskId",
                "reopenedTaskId",
                "followUpTaskId",
                "dispatchId",
                "dispatch_id",
                "newDispatchId",
                "reopenedDispatchId",
                "followUpDispatchId",
                "delivery",
                "messageId",
                "message_id",
            )
        ):
            orca_obj = obj
            break

    if orca_obj is not None:
        inner = orca_obj.get("result") if isinstance(orca_obj.get("result"), dict) else orca_obj
        status = inner.get("status") if isinstance(inner, dict) and isinstance(inner.get("status"), str) else ""
        orca_outcome = (
            inner.get("outcome")
            if isinstance(inner, dict) and isinstance(inner.get("outcome"), str)
            else (orca_obj.get("outcome") if isinstance(orca_obj.get("outcome"), str) else "")
        )
        failed_stage = (
            (inner.get("failedStage") or inner.get("failed_stage"))
            if isinstance(inner, dict)
            else None
        ) or orca_obj.get("failedStage") or orca_obj.get("failed_stage")
        inner_err = inner.get("error") if isinstance(inner, dict) else None
        if (
            orca_obj.get("ok") is False
            or bool(orca_obj.get("error"))
            or bool(inner_err)
            or bool(failed_stage)
            or explicit_error
            or orca_outcome.lower() in ("failed", "error")
            or (status and re.search(r"unconfirmed|failed|error|rejected|denied|inactive", status, re.I))
        ):
            err = orca_obj.get("error") or inner_err
            if isinstance(err, dict):
                detail = str(err.get("message") or err.get("code") or "orca_error")
            elif err:
                detail = str(err)
            elif failed_stage:
                detail = f"failedStage:{failed_stage}"
            elif status:
                detail = status
            else:
                detail = "orca_error"
            return {"outcome": "failed", "launchError": detail[:160]}

        if (
            orca_outcome.lower() in ("outcome_unknown", "unknown")
            or (status and re.search(r"outcome_unknown|unknown|pending_confirmation", status, re.I))
        ):
            return {"outcome": "incomplete"}

        receipt = {}
        if isinstance(inner, dict):
            for k in (
                "taskId",
                "task_id",
                "newTaskId",
                "new_task_id",
                "reopenedTaskId",
                "reopened_task_id",
                "followUpTaskId",
                "follow_up_task_id",
            ):
                if isinstance(inner.get(k), str) and inner[k].strip():
                    receipt["taskId"] = inner[k].strip()
                    break
            if "taskId" not in receipt:
                for nested in ("task", "followUp", "reopened"):
                    sub = inner.get(nested)
                    if isinstance(sub, dict):
                        val = sub.get("taskId") or sub.get("task_id") or sub.get("id")
                        if isinstance(val, str) and val.strip():
                            receipt["taskId"] = val.strip()
                            break

            raw_dispatch_id = None
            for k in (
                "newDispatchId",
                "new_dispatch_id",
                "reopenedDispatchId",
                "reopened_dispatch_id",
                "followUpDispatchId",
                "follow_up_dispatch_id",
                "dispatchId",
                "dispatch_id",
            ):
                if isinstance(inner.get(k), str) and inner[k].strip():
                    raw_dispatch_id = inner[k].strip()
                    break
            if not raw_dispatch_id:
                for nested in ("dispatch", "followUp", "reopened"):
                    sub = inner.get(nested)
                    if isinstance(sub, dict):
                        val = sub.get("dispatchId") or sub.get("dispatch_id") or sub.get("id")
                        if isinstance(val, str) and val.strip():
                            raw_dispatch_id = val.strip()
                            break
            if raw_dispatch_id and (not is_follow_up or raw_dispatch_id != follow_up_of):
                receipt["dispatchId"] = raw_dispatch_id

            delivery = inner.get("delivery")
            if isinstance(delivery, str) and delivery in DELIVERY_VALUES:
                receipt["delivery"] = delivery
            message_id = inner.get("messageId") or inner.get("message_id")
            if not message_id and isinstance(inner.get("message"), dict):
                message_id = inner["message"].get("id")
            has_message_id = isinstance(message_id, str) and bool(message_id.strip())
            has_ok_status = (status.lower() in ORCA_SUCCESS_STATUSES if status else False) or (
                orca_outcome.lower() in ORCA_SUCCESS_STATUSES if orca_outcome else False
            )
            has_ok_flag = orca_obj.get("ok") is True

            if is_follow_up:
                is_success = bool(
                    receipt.get("delivery")
                    or receipt.get("taskId")
                    or receipt.get("dispatchId")
                    or has_message_id
                    or (has_ok_flag and has_ok_status)
                    or (has_ok_flag and bool(raw_dispatch_id))
                )
            else:
                is_success = bool(receipt.get("taskId") or receipt.get("dispatchId"))

            if is_success:
                receipt["outcome"] = "succeeded"
                return receipt
        return {"outcome": "incomplete"}

    stripped = text.strip()
    if not stripped:
        if explicit_error:
            return {"outcome": "failed", "launchError": "command_failed"}
        return {"outcome": "incomplete"}

    if explicit_error or ORCA_ERROR_RE.search(stripped):
        return {"outcome": "failed", "launchError": stripped[:160]}

    # 非 JSON 人类可读输出：必须有明确成功词，且不把 follow_up_of 原 ID 冒充为新 dispatchId
    if ORCA_HUMAN_SUCCESS_RE.search(stripped):
        receipt = {}
        task_match = TASK_PATTERN.search(stripped)
        if task_match:
            receipt["taskId"] = task_match.group(0)
        for dm in DISPATCH_PATTERN.finditer(stripped):
            cand = dm.group(0)
            if not is_follow_up or cand != follow_up_of:
                receipt["dispatchId"] = cand
                break
        if re.search(r"\breopened\b", stripped, re.I):
            receipt["delivery"] = "reopened"
        elif re.search(r"\bfollow[_-]?up\b", stripped, re.I):
            receipt["delivery"] = "follow_up"
        if is_follow_up or receipt.get("taskId") or receipt.get("dispatchId"):
            receipt["outcome"] = "succeeded"
            return receipt

    return {"outcome": "incomplete"}


def extract_command_text(tool_input):
    for key in ("command", "CommandLine", "cmd"):
        val = tool_input.get(key)
        if isinstance(val, str) and val.strip():
            return val
    return ""


def handle_post_tool(event, host="claude"):
    """PostToolUse：回收先问选择，以及所有 Orca worker-start / send --to dispatch 真实回执（无论是否带 [ir:id]）。"""
    tool = event.get("tool_name")
    tool_input = event.get("tool_input") if isinstance(event.get("tool_input"), dict) else {}
    response = event.get("tool_response")
    if tool in ASK_TOOLS:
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
    if tool not in SHELL_TOOLS:
        return
    command = extract_command_text(tool_input)
    if not command:
        return

    is_worker_start = bool(ORCA_WORKER_START_RE.search(command))
    dispatch_target = DISPATCH_TARGET_RE.search(command) if ORCA_SEND_DISPATCH_RE.search(command) else None
    if not is_worker_start and not dispatch_target:
        return

    tag_match = TAG_PATTERN.search(command)
    flags = parse_cli_flags(command)
    follow_up_of = flags.get("--retry-of") or (dispatch_target.group(1) if dispatch_target else None)
    is_follow_up = bool(follow_up_of)
    intended_action = "follow_up" if is_follow_up else "dispatch"
    receipt = parse_orca_receipt(response, is_follow_up=is_follow_up, follow_up_of=follow_up_of)
    outcome = receipt.get("outcome", "incomplete")

    # 严格三态：只有匹配原生成功回执才记 dispatched=True；失败记 False+launchError；空或不完整回执省略 dispatched（保持未知）
    payload = {
        "source": "hook",
        "intendedAction": intended_action,
        "host": host if host in HOSTS else "unknown",
    }
    if outcome == "succeeded":
        payload["dispatched"] = True
    elif outcome == "failed":
        payload["dispatched"] = False
    if tag_match:
        payload["id"] = tag_match.group(1)
    session = session_of(event)
    if session:
        payload["session"] = session
    cwd = event.get("cwd") if isinstance(event.get("cwd"), str) else os.getcwd()
    if cwd:
        payload["cwd"] = cwd
    terminal = os.environ.get(ORCA_TERMINAL_KEY)
    if terminal:
        payload["terminal"] = terminal
    pane = orca_pane_env()
    if pane:
        payload["pane"] = pane
    if flags.get("--agent"):
        payload["agent"] = flags["--agent"]
    if flags.get("--model"):
        payload["model"] = flags["--model"]
    if flags.get("--effort"):
        payload["effort"] = flags["--effort"]
    title = flags.get("--task-title") or flags.get("--subject")
    if title:
        payload["title"] = title
    if outcome == "succeeded":
        if receipt.get("taskId"):
            payload["taskId"] = receipt["taskId"]
        if receipt.get("dispatchId"):
            payload["dispatchId"] = receipt["dispatchId"]
        if receipt.get("delivery"):
            payload["delivery"] = receipt["delivery"]
    if follow_up_of:
        payload["followUpOf"] = follow_up_of
    if outcome == "failed" and receipt.get("launchError"):
        payload["launchError"] = receipt["launchError"]

    post_json(DECISION_PATH, payload, COMMAND_TIMEOUT_MS)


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


def command_decision(args):
    if not args:
        print(
            "用法：intent-hook.py decision <self|dispatch|follow_up|unknown> [--id <事件编号>] [--session <会话>] "
            "[--agent <执行者>] [--model <模型>] [--policy <策略id>] [--task <taskId>] [--dispatch <dispatchId>] "
            "[--follow-up-of <dispatchId>] [--reason <理由>]",
            file=sys.stderr,
        )
        return 2
    intended = args[0]
    payload = {"source": "command", "intendedAction": intended}
    mapping = (
        ("--id", "id"),
        ("--session", "session"),
        ("--host", "host"),
        ("--agent", "agent"),
        ("--model", "model"),
        ("--effort", "effort"),
        ("--policy", "policyId"),
        ("--policy-version", "policyVersion"),
        ("--task", "taskId"),
        ("--dispatch", "dispatchId"),
        ("--follow-up-of", "followUpOf"),
        ("--delivery", "delivery"),
        ("--title", "title"),
        ("--reason", "reason"),
        ("--launch-error", "launchError"),
    )
    for flag, key in mapping:
        val = option(args, flag)
        if val:
            payload[key] = val
    terminal = os.environ.get(ORCA_TERMINAL_KEY)
    if terminal:
        payload["terminal"] = terminal
    pane = orca_pane_env()
    if pane:
        payload["pane"] = pane
    if intended == "self" or payload.get("launchError"):
        payload["dispatched"] = False
    elif payload.get("taskId") or payload.get("dispatchId"):
        payload["dispatched"] = True
    result = post_json(DECISION_PATH, payload, COMMAND_TIMEOUT_MS)
    print(
        f"已记录决策：{intended}（归属={result.get('attribution')}，方式={result.get('matchedBy')}"
        + (f"，事件={result.get('eventId')}" if result.get("eventId") else "")
        + (f"，缺口={result.get('gapReason')}" if result.get("gapReason") else "")
        + "）"
    )
    return 0


def command_correct(args):
    if len(args) < 2:
        print(
            "用法：intent-hook.py correct <事件编号> <self|dispatch|follow_up|unknown> "
            "[--delivery <accepted_first_pass|rework_quality|scope_change|env_failure|unknown>] "
            "[--context <标签1,标签2>] [--context-note <说明>] [--sample-source <business|probe|maintenance|unknown>] "
            "[--agent <执行者>] [--policy <策略id>] [--counter-prompt <反例摘要>] [--counter-action <动作>] [--note <备注>]",
            file=sys.stderr,
        )
        return 2
    payload = {"eventId": args[0], "expectedAction": args[1]}
    delivery = option(args, "--delivery")
    if delivery:
        payload["deliveryOutcome"] = delivery
    ctx = option(args, "--context")
    if ctx:
        payload["preContext"] = [item.strip() for item in ctx.split(",") if item.strip()]
    ctx_note = option(args, "--context-note")
    if ctx_note:
        payload["preContextNote"] = ctx_note
    sample_source = option(args, "--sample-source")
    if sample_source:
        payload["sampleSource"] = sample_source
    agent = option(args, "--agent")
    if agent:
        payload["expectedAgent"] = agent
    policy_id = option(args, "--policy")
    if policy_id:
        payload["expectedPolicyId"] = policy_id
    note = option(args, "--note")
    if note:
        payload["note"] = note
    counter_prompt = option(args, "--counter-prompt")
    if counter_prompt:
        payload["counterExample"] = {
            "promptSummary": counter_prompt,
            "expectedAction": option(args, "--counter-action") or "self",
            "preContext": [],
        }
    result = post_json(CASE_PATH, payload, COMMAND_TIMEOUT_MS)
    print(f"已保存纠正案例 {result.get('caseId')}（事件 {args[0]} → 期望 {args[1]}）")
    return 0


def command_propose(args):
    if not args:
        print("用法：intent-hook.py propose <提案文件> [--tag <进化编号>] [--base-version <策略版本>]", file=sys.stderr)
        return 2
    with open(args[0], encoding="utf-8") as handle:
        proposal = json.load(handle)
    if not isinstance(proposal, dict):
        print("提案文件必须是 JSON 对象：{\"summary\": ..., \"intents\" 或 \"deltas\": [...]}", file=sys.stderr)
        return 2
    payload = {"summary": proposal.get("summary", "")}
    if "deltas" in proposal:
        payload["deltas"] = proposal.get("deltas")
    if "intents" in proposal:
        payload["intents"] = proposal.get("intents")
    base_version = option(args, "--base-version") or proposal.get("basePolicyVersion")
    if isinstance(base_version, str) and base_version.strip():
        payload["basePolicyVersion"] = base_version.strip()
    tag = option(args, "--tag")
    if tag:
        payload["tag"] = tag
    result = post_json(PROPOSAL_PATH, payload, PROPOSAL_TIMEOUT_MS)
    status = result.get("status")
    if status == "applied":
        print(
            f"已提交提案 {result.get('proposalId')}（{result.get('intents')} 类意图），"
            f"已通过独立验证并生效，改动 {result.get('changed')} 类；可在 Proxy RS 进化台账回滚"
        )
    elif status == "candidate":
        reasons = "、".join(result.get("blockedReasons") or []) or "待评估"
        print(
            f"已提交候选提案 {result.get('proposalId')}（增量 {result.get('deltas')} 行，"
            f"评估状态={result.get('evalStatus')}，未自动覆盖线上规则；原因：{reasons}）"
        )
    else:
        print(f"已提交提案 {result.get('proposalId')}，与现有意图表没有差异，已舍弃")
    return 0


def run_command(name, args):
    """主 agent / worker 主动调用的子命令：失败要明确报错，便于对方修正后重试。"""
    try:
        if name == "feedback":
            return command_feedback(args)
        if name == "decision":
            return command_decision(args)
        if name == "correct":
            return command_correct(args)
        return command_propose(args)
    except (OSError, ValueError, urllib.error.URLError) as error:
        print(f"失败：{error}", file=sys.stderr)
        return 1


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode in ("feedback", "decision", "correct", "propose"):
        sys.exit(run_command(mode, sys.argv[2:]))
    if mode == "post":
        host = sys.argv[2] if len(sys.argv) > 2 else "claude"
        event = read_event()
        if os.environ.get("PROXY_RS_INTENT_ROUTER") != "0" and isinstance(event, dict):
            try:
                handle_post_tool(event, host)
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
