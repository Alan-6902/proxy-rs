#!/usr/bin/env python3
"""意图路由的本机预判服务：常驻 JEV-9B（MLX 8 位），对一条消息在给定选项里给出概率。

由 Proxy RS 拉起，只监听 127.0.0.1，请求须带 x-jev-token（值取环境变量 JEV_TOKEN）。
  GET  /health      加载完成后返回 {"ready": true}
  POST /v1/choose   {"state": "...", "options": ["...", ...]} → {"probs": [...], "ms": 12.3, "tokens": 400}
模型推理不是线程安全的，服务单线程逐个处理请求。
stdin 读到 EOF 就退出：Proxy RS 无论怎么结束（含被强杀），系统都会关闭管道，不留孤儿进程。
用法：python -I server.py --model <模型目录> --port <端口>
"""

import argparse
import hmac
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import mlx.core as mx
import numpy as np
from mlx_lm.utils import load_model
from safetensors.numpy import load_file
from transformers import AutoTokenizer

KIND = "choice"
QUESTION = "Which kind of task does this message to a coding assistant ask for?"
LETTERS = "ABCDEFGHIJKLMNOP"
MIN_OPTIONS = 2
STATE_CHARS = 2000
OPTION_CHARS = 200
BODY_LIMIT = 64 * 1024
TOKEN_HEADER = "x-jev-token"
READY_LINE = "JEV ready"


class Jev:
    def __init__(self, model_dir):
        started = time.perf_counter()
        self.model, _ = load_model(model_dir)
        mx.eval(self.model.parameters())
        self.tok = AutoTokenizer.from_pretrained(str(model_dir))
        head = load_file(str(model_dir / "head.safetensors"))
        self.W = mx.array(head["proj.weight"].astype(np.float32))
        self.b = mx.array(head["proj.bias"].astype(np.float32))
        cfg = json.loads((model_dir / "judge_config.json").read_text(encoding="utf-8"))
        self.start = cfg["slots"]["ranges"][KIND][0]
        self.temp = json.loads((model_dir / "calibration.json").read_text(encoding="utf-8"))["per_kind"][KIND]
        self.load_seconds = time.perf_counter() - started

    def choose(self, state, options):
        lines = [f"{LETTERS[i]}) {o}" for i, o in enumerate(options)]
        text = f"[kind] {KIND}\n[state] {state}\n[question] {QUESTION}\n[options]\n" + "\n".join(lines) + "\n[decision]:"
        ids = self.tok(text, add_special_tokens=False)["input_ids"]
        started = time.perf_counter()
        hidden = self.model.model(mx.array([ids]))[0, -1].astype(mx.float32)
        z = (self.W @ hidden + self.b) / self.temp
        probs = np.array(mx.softmax(z[self.start : self.start + len(options)], axis=0)).tolist()
        return {"probs": probs, "ms": round((time.perf_counter() - started) * 1000, 1), "tokens": len(ids)}


def parse_choose(raw):
    body = json.loads(raw)
    state, options = body.get("state"), body.get("options")
    if not isinstance(state, str) or not state.strip():
        raise ValueError("state 不能为空")
    if not isinstance(options, list) or not MIN_OPTIONS <= len(options) <= len(LETTERS):
        raise ValueError(f"options 须为 {MIN_OPTIONS}–{len(LETTERS)} 项")
    if not all(isinstance(o, str) and o.strip() for o in options):
        raise ValueError("options 每项须为非空字符串")
    return state[:STATE_CHARS], [o[:OPTION_CHARS] for o in options]


def make_handler(jev, token):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, status, payload):
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def authorized(self):
            return hmac.compare_digest(self.headers.get(TOKEN_HEADER, ""), token)

        def do_GET(self):
            if self.path != "/health":
                return self.reply(404, {"error": "not found"})
            if not self.authorized():
                return self.reply(401, {"error": "unauthorized"})
            self.reply(200, {"ready": True, "loadSeconds": round(jev.load_seconds, 1)})

        def do_POST(self):
            if self.path != "/v1/choose":
                return self.reply(404, {"error": "not found"})
            if not self.authorized():
                return self.reply(401, {"error": "unauthorized"})
            try:
                length = int(self.headers.get("content-length", "0"))
            except ValueError:
                length = -1
            if not 0 < length <= BODY_LIMIT:
                return self.reply(413 if length > BODY_LIMIT else 400, {"error": "请求体长度无效"})
            try:
                state, options = parse_choose(self.rfile.read(length))
            except (ValueError, AttributeError) as error:
                return self.reply(400, {"error": str(error)})
            self.reply(200, jev.choose(state, options))

    return Handler


def exit_on_stdin_eof():
    try:
        while sys.stdin.buffer.read(4096):
            pass
    except OSError:
        pass
    os._exit(0)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    token = os.environ.get("JEV_TOKEN", "")
    if not token:
        sys.exit("缺少环境变量 JEV_TOKEN")
    threading.Thread(target=exit_on_stdin_eof, daemon=True).start()
    jev = Jev(Path(args.model).expanduser())
    jev.choose("预热", ["a", "b"])
    server = HTTPServer(("127.0.0.1", args.port), make_handler(jev, token))
    print(f"{READY_LINE} port={args.port} load={jev.load_seconds:.1f}s", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
