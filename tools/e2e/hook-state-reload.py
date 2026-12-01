#!/usr/bin/env python3
"""Hook state across a real /reload, driven through Pi's terminal UI in a pseudo-terminal.

RPC mode has no reload command, so this types into the real TUI: toggle a hook group, run a turn
of tool calls, type /reload, run another turn, quit. A loopback scripted provider answers. The
session file is the oracle: the toggle must survive the reload, the hook engine must keep running
after it (the warm-up turn counter is per API object and /reload replaces those), and the hook
state must stay a handful of small entries.

  python3 tools/e2e/hook-state-reload.py
"""
import fcntl, glob, json, os, pty, select, shutil, struct, sys, tempfile, termios, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPO = os.path.realpath(os.path.join(os.path.dirname(__file__), "..", ".."))
CALLS = 14
state = {"cursor": 0}

class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length", "0")))
        n = state["cursor"]; state["cursor"] += 1
        more = n < CALLS
        delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"call-{time.time_ns()}", "type": "function", "function": {"name": "TaskManage", "arguments": json.dumps({"operations": [{"key": "l", "op": "list"}]})}}]} if more else {"role": "assistant", "content": "done"}
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.end_headers()
        for chunk in ({"choices": [{"index": 0, "delta": delta, "finish_reason": None}]}, {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if more else "stop"}]}):
            self.wfile.write(("data: " + json.dumps({"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "script", **chunk}) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")

def hook_entries(agent):
    out = []
    for path in glob.glob(os.path.join(agent, "sessions", "*", "*.jsonl")):
        with open(path, encoding="utf8") as handle:
            for line in handle:
                if '"customType":"pi-swarm-hook-state"' in line: out.append((len(line.encode()), json.loads(line)["data"]))
    return out

def main():
    root = os.path.realpath(tempfile.mkdtemp(prefix="hook-reload-")); agent = os.path.join(root, "agent"); work = os.path.join(root, "workspace")
    os.makedirs(agent); os.makedirs(work)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Provider); threading.Thread(target=server.serve_forever, daemon=True).start()
    with open(os.path.join(agent, "models.json"), "w") as handle:
        json.dump({"providers": {"local": {"baseUrl": f"http://127.0.0.1:{server.server_address[1]}/v1", "api": "openai-completions", "apiKey": "dummy", "models": [{"id": "script", "contextWindow": 200000, "maxTokens": 2048, "reasoning": False}]}}}, handle)
    env = dict(os.environ, HOME=root, PI_CODING_AGENT_DIR=agent, PI_SWARM_STATE_DIR=os.path.join(root, "state"), PI_SWARM_SUBAGENT="0", PI_SWARM_NO_HOOKS="0", TERM="xterm-256color")
    env.pop("TERN_PANE", None)
    argv = ["pi", "--model", "local/script", "--no-extensions", "--extension", os.path.join(REPO, "extensions/hooks/index.ts"), "--extension", os.path.join(REPO, "extensions/taskmanage/index.ts"), "--no-tools", "--tools", "TaskManage", "--no-skills", "--no-context-files", "--no-prompt-templates", "--approve"]
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(work); os.execvpe(argv[0], argv, env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
    screen = bytearray()
    def pump(seconds):
        end = time.time() + seconds
        while time.time() < end:
            ready, _, _ = select.select([fd], [], [], 0.1)
            if ready:
                try: screen.extend(os.read(fd, 65536))
                except OSError: return
    def type_line(text): os.write(fd, text.encode()); pump(0.3); os.write(fd, b"\r")
    def wait(predicate, seconds):
        end = time.time() + seconds
        while time.time() < end:
            pump(0.5)
            if predicate(): return True
        return False
    last = lambda: (hook_entries(agent) or [(0, {"counts": {"executed": 0}, "enabled": {}})])[-1][1]
    proof, ok = {}, False
    try:
        pump(6)
        type_line("/hooks autogenskills on"); wait(lambda: last().get("enabled", {}).get("autogenskills") is True, 15)
        state["cursor"] = 0; type_line("first turn")
        wait(lambda: last()["counts"].get("executed", 0) > 40, 90); pump(2)
        before = last(); proof["toggle_written"] = before.get("enabled", {}).get("autogenskills") is True; proof["before_reload"] = {"executed": before["counts"].get("executed"), "enabled": before.get("enabled"), "entries": len(hook_entries(agent))}
        type_line("/reload"); pump(8)
        state["cursor"] = 0; type_line("second turn")
        wait(lambda: last()["counts"].get("executed", 0) > before["counts"].get("executed", 0) + 20, 90); pump(2)
        after = last(); entries = hook_entries(agent)
        proof["after_reload"] = {"executed": after["counts"].get("executed"), "enabled": after.get("enabled"), "entries": len(entries), "total_bytes": sum(size for size, _ in entries), "largest_bytes": max(size for size, _ in entries)}
        proof["reload_seen_on_screen"] = b"eload" in bytes(screen)
        ok = (proof["toggle_written"] and before.get("enabled", {}).get("autogenskills") is True and after.get("enabled", {}).get("autogenskills") is True
              and after["counts"].get("executed", 0) - before["counts"].get("executed", 0) > 20 and proof["after_reload"]["largest_bytes"] < 8192 and proof["after_reload"]["entries"] <= 8)
    finally:
        try: os.write(fd, b"\x03"); pump(0.5); os.write(fd, b"\x03"); pump(1)
        except OSError: pass
        try: os.kill(pid, 9)
        except OSError: pass
        server.shutdown()
        if not ok: sys.stderr.write(bytes(screen[-1500:]).decode("utf8", "replace") + "\n")
        shutil.rmtree(root, ignore_errors=True)
    print(json.dumps({"ok": ok, **proof}, indent=1)); sys.exit(0 if ok else 1)

main()
