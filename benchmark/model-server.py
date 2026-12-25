#!/usr/bin/env python3
"""Local open-source model server for autonodus benchmark.

Serves Qwen2.5-0.5B-Instruct (GGUF Q4_K_M, Apache-2.0) via llama-cpp-python
on CPU. POST /consult {system, user} -> {text, usage, latencyMs}.
Single-threaded inference with a lock: decisions are serialized, which is
part of the measured cost of a local small model.
"""
import json, os, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.expanduser("~/.cache/pylibs"))
from llama_cpp import Llama

MODEL_PATH = os.environ.get(
    "AUTONODUS_MODEL_PATH",
    os.path.expanduser("~/workspace/autonodus-research/models/qwen2.5-0.5b-instruct-q4_k_m.gguf"))
PORT = int(os.environ.get("AUTONODUS_MODEL_PORT", "11435"))

llm = Llama(model_path=MODEL_PATH, n_ctx=2048,
            n_threads=int(os.environ.get("AUTONODUS_MODEL_THREADS", "2")), verbose=False)
lock = threading.Lock()
SCHEMA = {
    "type": "object",
    "properties": {"command": {"type": "string", "enum": [
        "NORMAL_MODE", "ACTIVATE_CIRCUIT_BREAKER",
        "ACTIVATE_THROTTLE", "USE_CACHE_ONLY"]}},
    "required": ["command"], "additionalProperties": False,
}

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        body = json.dumps({"ok": True, "model": os.path.basename(MODEL_PATH)}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        req = json.loads(self.rfile.read(length) or b"{}")
        started = time.time()
        if not lock.acquire(blocking=False):
            # Capacity limit, honestly surfaced: a busy local model rejects
            # instead of queueing decisions past their usefulness.
            body = json.dumps({"text": "", "busy": True,
                "usage": {"promptTokenCount": 0, "candidatesTokenCount": 0,
                          "model": os.path.basename(MODEL_PATH), "local": True, "busy": True},
                "latencyMs": 0}).encode()
            self.send_response(503); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body))); self.end_headers()
            self.wfile.write(body); return
        try:
            out = llm.create_chat_completion(
                messages=[
                    {"role": "system", "content": req.get("system", "")},
                    {"role": "user", "content": req.get("user", "")},
                ],
                temperature=0, max_tokens=32,
                response_format={"type": "json_object", "schema": SCHEMA},
            )
        finally:
            lock.release()
        text = out["choices"][0]["message"]["content"]
        usage = out.get("usage", {})
        body = json.dumps({
            "text": text,
            "usage": {"promptTokenCount": usage.get("prompt_tokens"),
                      "candidatesTokenCount": usage.get("completion_tokens"),
                      "model": os.path.basename(MODEL_PATH),
                      "local": True},
            "latencyMs": round((time.time() - started) * 1000),
        }).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)

if __name__ == "__main__":
    print(f"model server ready on {PORT}: {MODEL_PATH}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
