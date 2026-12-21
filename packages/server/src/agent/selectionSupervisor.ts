export const selectionSupervisor = String.raw`
import ctypes
import hashlib
import hmac
import json
import os
import re
import select
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

def group_alive(pid):
    try:
        os.killpg(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True

def cleanup(child):
    for sig in (signal.SIGTERM, signal.SIGKILL):
        if not group_alive(child.pid):
            break
        try:
            os.killpg(child.pid, sig)
        except ProcessLookupError:
            break
        except PermissionError:
            # macOS can report EPERM while the group leader is a zombie.
            pass
        until = time.monotonic() + (0.3 if sig == signal.SIGTERM else 2)
        while time.monotonic() < until:
            child.poll()
            if child.returncode is not None:
                while True:
                    try:
                        if not os.waitpid(-child.pid, os.WNOHANG)[0]:
                            break
                    except ChildProcessError:
                        break
            if not group_alive(child.pid):
                break
            time.sleep(0.01)
    child.wait(timeout=2)
    if group_alive(child.pid):
        raise RuntimeError("process group did not exit")

def execute(root):
    request = json.loads((root / "request.json").read_bytes())
    until = time.monotonic() + request["timeout_ms"] / 1000
    with socket.create_connection(("127.0.0.1", request["port"]), timeout=2) as control:
        with control.makefile("rb", buffering=0) as reply:
            challenge = reply.readline(80).strip()
            proof = hmac.new(bytes.fromhex(request["token"]), challenge, hashlib.sha256).hexdigest()
            control.sendall((proof + "\n").encode("ascii"))
            if reply.readline(16) != b"grant\n":
                return 1
            if sys.platform == "linux" and ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:
                raise RuntimeError("could not set child subreaper")
            with socket.create_connection(("127.0.0.1", request["port"]), timeout=2) as stream:
                with stream.makefile("rb", buffering=0) as channel:
                    challenge = channel.readline(80).strip()
                    proof = hmac.new(bytes.fromhex(request["token"]), challenge, hashlib.sha256).hexdigest()
                    stream.sendall((proof + "\n").encode("ascii"))
                    if channel.readline(16) != b"stream\n":
                        return 1
                stream.setblocking(True)
                # Keep the launch gate separate from MCP stdin until the group is registered.
                gate = """import os, sys
if os.read(0, 1) != b"+":
    sys.exit(1)
os.dup2(1, 0)
os.execv(sys.argv[1], [sys.argv[1], "--project", os.getcwd(), "--supervised-pgid", str(os.getpgrp()), *sys.argv[2:]])
"""
                scratch = ["--supervised-scratch", ".mcp-" + root.name] if request.get("scratch") else []
                child = subprocess.Popen(
                    [sys.executable, "-I", "-B", "-c", gate, request["command"], *scratch],
                    env={"PATH": "/usr/bin:/bin", "HOME": str(root), "TMPDIR": str(root)},
                    start_new_session=True, stdin=subprocess.PIPE, stdout=stream, stderr=subprocess.DEVNULL,
                )
            reason = "cancelled"
            try:
                control.sendall(f"group {child.pid}\n".encode("ascii"))
                if reply.readline(16) == b"run\n":
                    child.stdin.write(b"+")
                    child.stdin.close()
                    while child.poll() is None:
                        remaining = until - time.monotonic()
                        if remaining <= 0:
                            reason = "timeout"
                            break
                        if select.select([control], [], [], min(remaining, 0.025))[0]:
                            break
                    else:
                        reason = "ok" if child.returncode == 0 else "failed"
            finally:
                cleanup(child)
            control.sendall(("done " + reason + "\n").encode("ascii"))
            return 0

if __name__ == "__main__":
    try:
        operation = sys.argv[1]
        if not re.fullmatch(r"[a-f0-9]{32}", operation):
            raise ValueError()
        root = Path(os.environ["DESIGNRAIL_SELECTION_ROOT"]) / operation
        sys.exit(execute(root))
    except Exception:
        print("Selection supervisor failed", file=sys.stderr)
        sys.exit(1)
`;
