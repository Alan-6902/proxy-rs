#!/usr/bin/env python3
"""Proxy RS 意图路由 hook：用户提交消息时向本机服务要一条执行建议，注入给主 agent。

用法：intent-hook.py <claude|codex|cursor|kiro>
- claude / codex：UserPromptSubmit，输出 hookSpecificOutput.additionalContext
- cursor：beforeSubmitPrompt，输出 {"continue": true, "additional_context": ...}
- kiro：userPromptSubmit，stdout 纯文本即追加的上下文

任何故障（服务没开、超时、令牌缺失、输入异常）都静默放行，绝不挡住用户的消息。
设置环境变量 PROXY_RS_INTENT_ROUTER=0 可临时关闭；PROXY_RS_INTENT_DEBUG=1 把故障写到 stderr。
"""

import json
import os
import sys
import urllib.error
import urllib.request

HOME_DIR = os.path.join(os.path.expanduser("~"), ".local", "share", "proxy-rs", "intent-router")
TOKEN_FILE = os.path.join(HOME_DIR, "token")
ENDPOINT_FILE = os.path.join(HOME_DIR, "endpoint.json")
TOKEN_HEADER = "x-intent-token"
ROUTE_PATH = "/v1/route"
DEFAULT_PORT = 12895
DEFAULT_TIMEOUT_MS = 7500
# 服务端请求体上限是 64 KiB；中文按 3 字节算，留足余量
PROMPT_CHARS = 16000
HOSTS = ("claude", "codex", "cursor", "kiro")
PROMPT_KEYS = ("prompt", "user_prompt", "userPrompt", "message")
ORCA_ENV_KEYS = ("ORCA_TERMINAL_HANDLE", "ORCA_PANE_KEY", "ORCA_AGENT_PANE")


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


def request_advice(host, event):
    prompt = extract_prompt(event)
    if not prompt.strip():
        return ""
    token = read_token()
    if not token:
        debug("令牌不存在，Proxy RS 可能没启动过")
        return ""
    port, timeout_ms = read_endpoint()
    body = json.dumps(
        {
            "prompt": prompt[:PROMPT_CHARS],
            "host": host,
            "inOrca": any(os.environ.get(key) for key in ORCA_ENV_KEYS),
            "cwd": event.get("cwd") if isinstance(event.get("cwd"), str) else os.getcwd(),
        },
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{ROUTE_PATH}",
        data=body,
        method="POST",
        headers={"content-type": "application/json", TOKEN_HEADER: token},
    )
    # 本机地址不走任何代理（宿主可能带着 HTTP(S)_PROXY）
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=max(timeout_ms, 500) / 1000) as response:
        data = json.loads(response.read().decode("utf-8"))
    advice = data.get("advice") if isinstance(data, dict) else None
    if not advice:
        debug(f"未注入：skip={data.get('skip')} error={data.get('error')}")
        return ""
    text = advice.get("text")
    return text if isinstance(text, str) else ""


def main():
    host = sys.argv[1] if len(sys.argv) > 1 else ""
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
