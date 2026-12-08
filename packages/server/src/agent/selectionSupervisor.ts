export const selectionSupervisor = String.raw`
import ctypes
import hashlib
import hmac
import json
import os
import re
import selectors
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

LIMIT = 4 * 1024 * 1024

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

def publish(root, name, raw):
    pending = root / (name + ".pending")
    fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(raw)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(pending, root / name)

def execute(root, operation):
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
            argv = [sys.executable, "-E", "-s", "-B", "-X", "utf8", *request["args"]]
            # The child cannot enter the Host before its process group is registered.
            gate = 'import os,sys; os.read(0,1)==b"+" and os.execv(sys.executable,sys.argv[1:])'
            child = subprocess.Popen(
                [sys.executable, "-I", "-B", "-c", gate, *argv],
                env={"PATH": "/usr/bin:/bin", "HOME": str(root), "TMPDIR": str(root),
                     "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"},
                start_new_session=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            reason = "failed"
            output = bytearray()
            total = 0
            try:
                control.sendall(f"group {child.pid}\n".encode("ascii"))
                if reply.readline(16) != b"run\n":
                    reason = "cancelled"
                else:
                    child.stdin.write(b"+")
                    child.stdin.close()
                    control.setblocking(False)
                    with selectors.DefaultSelector() as selector:
                        selector.register(control, selectors.EVENT_READ)
                        selector.register(child.stdout, selectors.EVENT_READ)
                        selector.register(child.stderr, selectors.EVENT_READ)
                        while len(selector.get_map()) > 1 or child.poll() is None:
                            remaining = until - time.monotonic()
                            if remaining <= 0:
                                reason = "timeout"
                                break
                            events = selector.select(min(remaining, 0.1))
                            if any(key.fileobj is control for key, _ in events):
                                reason = "cancelled"
                                break
                            for key, _ in events:
                                data = os.read(key.fd, 65536)
                                if not data:
                                    selector.unregister(key.fileobj)
                                else:
                                    total += len(data)
                                    if key.fileobj is child.stdout and total <= LIMIT:
                                        output.extend(data)
                            if total > LIMIT:
                                reason = "output_limit"
                                break
                        else:
                            reason = "ok"
            finally:
                cleanup(child)
            if reason == "ok":
                raw = bytes(output)
                publish(root, "result", raw)
                publish(root, "complete.json", json.dumps({
                    "operation": operation, "exit_code": child.returncode,
                    "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                }).encode("ascii"))
            control.settimeout(1)
            control.sendall(("done " + reason + "\n").encode("ascii"))
            return 0

if __name__ == "__main__":
    try:
        operation = sys.argv[1]
        if not re.fullmatch(r"[a-f0-9]{32}", operation):
            raise ValueError()
        root = Path(os.environ["DESIGNRAIL_SELECTION_ROOT"]) / operation
        sys.exit(execute(root, operation))
    except Exception:
        print("Selection supervisor failed", file=sys.stderr)
        sys.exit(1)
`;
