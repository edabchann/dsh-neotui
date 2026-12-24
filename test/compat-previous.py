#!/usr/bin/env python3
"""Exercise the checkout's standalone client against real 0.2/0.3/0.4 Web Hosts.

No TUI bundle is installed on these Hosts. See docs/compatibility.md for the
tested versions and the session history endpoint selected for each generation.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]


def cli_version(path, generations):
    cli = Path(path).expanduser().resolve(strict=True)
    manifest = json.loads((cli.parents[1] / "package.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    if isinstance(generations, str):
        generations = (generations,)
    if (manifest.get("name") != "@deepseek-ai/dsh" or not any(version.startswith(generation + ".") for generation in generations)
            or cli != cli.parents[1] / manifest["bin"]["dsh"] or not os.access(cli, os.X_OK)):
        raise ValueError(f"expected an executable @deepseek-ai/dsh {' or '.join(generations)}.x lib/bin.js; got {cli} ({version})")
    return str(cli), version


def session(fx, port, token, sid):
    items = fx.api_session(port, token, "session/list", {"_request": {}})["items"]
    if [item["sessionId"] for item in items] != [sid]:
        raise RuntimeError("--session did not preserve exactly the one seeded session")
    return items[0]


def scenario(fx, port, token, deltas, protocol, history_endpoint="session/page"):
    def marker():
        return secrets.token_hex(4).upper()

    history, title, prompt = "OLD" + marker(), "ROW" + marker(), "ASK" + marker()
    head, tail = "LIVE" + marker(), "DONE" + marker()
    sid = fx.seed_session(port, token, history)
    # Never let a message substring satisfy the independent title check.
    fx.api_session(port, token, "session/rename", {"request": {"sessionId": sid, "title": title}})
    # The stub reads this list on each request. Only the second turn can emit
    # the live markers; they cannot be repainted from the initial transcript.
    deltas[:] = [head, " one", " two", " three ", tail]

    def drive(fd, out, drain, set_size):
        def until(*markers, diagnostics=False):
            deadline = time.monotonic() + 30
            while True:
                text = trace.read_text(errors='replace') if diagnostics else fx.plain(b"".join(out))
                missing = [m for m in markers if m not in text]
                if not missing:
                    return text
                if time.monotonic() >= deadline or not drain(0.15, out):
                    raise RuntimeError(f"missing PTY output: {missing}")

        until(title, history + "-MSG")
        text = until("[api] $events ready", "[api] session/follow baseline",
                     f"[api] host protocol: {protocol}", diagnostics=True)
        if "protocol detection inconclusive" in text:
            raise RuntimeError("client guessed the protocol instead of identifying the Host")
        session(fx, port, token, sid)
        print(f"  PASS auto-detected {protocol}, restored title + history, no extra draft, mux ready")
        os.write(fd, b"i")
        until("INSERT")
        os.write(fd, prompt.encode() + b"\r")
        if tail in until(head) or not session(fx, port, token, sid).get("running"):
            raise RuntimeError("first assistant delta not visible during the active turn")
        until(tail)
        print("  PASS live assistant head during active turn, then tail")
        os.write(fd, b"\x1b")
        drain(0.3, out)  # Let the terminal parser disambiguate a lone Escape.
        os.write(fd, b" sc")
        until("缓存诊断", "按输入量加权")
        os.write(fd, b"2")
        until("新到旧", "事件序号")
        os.write(fd, b"q")
        drain(0.3, out)
        print("  PASS cache diagnostic overview and requests via keyboard")
        os.write(fd, b"\x11")  # Ctrl+Q in NORMAL mode
        drain(4, out)

    env = fx.private_env(os.path.join(fx.TESTHOME, "client"))
    env["DSH_TUI_TOKEN"] = token
    env["DSH_TUI_DEBUG"] = "1"
    trace = Path(fx.TESTHOME) / 'diagnostics.log'
    with trace.open('xb') as sink:
        raw = fx.run_pty(["node", str(ROOT / "bin/dsh-tui.js"), "--attach", f"http://127.0.0.1:{port}",
                          "--session", sid], env, 70, 160, drive, 0.2, stderr=sink)
    if not (b"\x1b[?1049h" in raw and b"\x1b[?1049l" in raw):
        raise RuntimeError("client did not enter and restore the alternate screen")
    if b'[dsh-tui]' in raw or b'[api]' in raw:
        raise RuntimeError('diagnostic output corrupted the PTY')
    output = raw + trace.read_bytes()
    if any(term in output for term in (b"TypeError", b"RangeError", b"fatal:", token.encode())):
        raise RuntimeError("runtime error or launch token in client output")

    deadline = time.monotonic() + 20
    while (item := session(fx, port, token, sid)).get("running"):
        if time.monotonic() >= deadline:
            raise RuntimeError("client-submitted turn never settled")
        time.sleep(0.25)
    page = fx.api_session(port, token, history_endpoint, {"request": {
        "address": {"kind": "session", "sessionId": sid},
        "throughSeq": item["projections"]["asOfSeq"], "maxMessages": 60,
    }})
    events = [r["event"] for r in page["records"]]
    for kind, needle in (("user/message", prompt), ("assistant/message", tail)):
        if sum(e["type"] == kind and needle in json.dumps(e["data"]) for e in events) != 1:
            raise RuntimeError(f"expected exactly one durable {kind} for the PTY turn")
    # The Host may inject user/message context before the first prompt. Check
    # the tail after our identified PTY prompt, not the whole session count.
    submitted = next(e['seq'] for e in events if e['type'] == 'user/message' and prompt in json.dumps(e['data']))
    if any(e['type'] == 'user/message' and e['seq'] > submitted for e in events):
        raise RuntimeError('a local action submitted an extra user prompt')
    print("  PASS one persisted user prompt + assistant answer, alternate screen restored")


def check(cli, version, protocol, *, run_scenario=scenario, history_endpoint="session/page"):
    print(f"DSH {version} · standalone --attach")
    with tempfile.TemporaryDirectory(prefix="neotui-compat-") as tmp, patch.dict(os.environ, {
        "HOME": tmp, "TMPDIR": tmp, "TERM": "xterm-256color", "LANG": "C.UTF-8",
        "PATH": os.environ["PATH"], "DSH_TUI_TEST_CLI": cli,
    }, clear=True):
        # The PTY fixture selects its CLI and allocates its private DSH_HOMEs
        # at import time. Re-load for each version; never inherit a live profile.
        spec = importlib.util.spec_from_file_location("pty_crash", ROOT / "test/pty-crash.py")
        fx = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(fx)
        fx.REPO = os.path.join(tmp, "workspace")  # Host cwd, session workspace and PTY cwd
        os.mkdir(fx.REPO)
        deltas = ["seed-answer"]
        stub, stub_port = fx.start_stub_llm(stream_deltas=deltas, stream_delay=1)
        try:
            local = f"http://127.0.0.1:{stub_port}"
            # Send HTTPS update checks to a stub with no CONNECT support.
            os.environ.update(NODE_USE_ENV_PROXY="1", HTTPS_PROXY=local, NO_PROXY="127.0.0.1")
            host, port, token, log = fx.boot_private_host(extra_env={
                "DEEPSEEK_BASE_URL": local, "DEEPSEEK_API_KEY": "stub-only",
            })
            if host is None:
                raise RuntimeError(f"private DSH {version} Web Host failed to boot")
            try:
                run_scenario(fx, port, token, deltas, protocol, history_endpoint)
            finally:
                host.terminate()
                try:
                    host.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    host.kill()
                    host.wait()
                log.close()
        finally:
            stub.shutdown()
            stub.server_close()
            fx._fixture.cleanup()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--previous-cli", default=os.environ.get("DSH_TUI_PREVIOUS_CLI"),
                        help="DSH 0.2.x lib/bin.js (or set DSH_TUI_PREVIOUS_CLI)")
    parser.add_argument("--current-cli", help="also test this 0.3.x lib/bin.js")
    parser.add_argument("--next-cli", help="also test this 0.4.x lib/bin.js")
    args = parser.parse_args()
    if not args.previous_cli:
        parser.error("provide --previous-cli or DSH_TUI_PREVIOUS_CLI; no implicit PATH fallback")
    sys.dont_write_bytecode = True
    check(*cli_version(args.previous_cli, "0.2"), "0.1.5")
    if args.current_cli:
        check(*cli_version(args.current_cli, "0.3"), "0.3")
    if args.next_cli:
        check(*cli_version(args.next_cli, "0.4"), "0.3", history_endpoint="session/events")
