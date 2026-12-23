"""Push one image to the registry, again when the registry or the network failed for a moment.

GHCR answered `unknown blob` once after every layer was pushed (2.8.29). Pushing the same local image again is safe:
the tag and its content stay the same. Only failures known to pass are tried again; a refused login, a missing
permission, a wrong name and anything unknown end the step at once with Docker's own exit status.
"""
import argparse
import os
import re
import signal
import subprocess
import sys
import threading
import time

ATTEMPTS = 3
TIMED_OUT = 124
PERMANENT = re.compile(
    r"denied|unauthorized|forbidden|authentication required|insufficient[_ ]scope|no basic auth|"
    r"invalid reference|invalid tag|repository name|does not exist|no such image|name unknown|not found", re.I)
TRANSIENT = re.compile(
    r"unknown blob|blob upload (?:unknown|invalid)|too ?many ?requests|"
    r"(?:HTTP status|status code|unexpected status)[^\n]{0,60}\b(?:429|5\d\d)\b|"
    r"internal server error|bad gateway|service unavailable|gateway time-?out|"
    r"connection (?:reset|refused|timed out)|broken pipe|unexpected EOF|(?<!\w)EOF\s*$|i/o timeout|TLS handshake timeout|"
    r"deadline exceeded|request canceled|no route to host|network is unreachable|temporary failure|server misbehaving",
    re.I | re.M)


def push(command: list[str], timeout: float) -> tuple[int, str]:
    """Runs the command, shows its output as it comes and returns (exit status, output)."""
    child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             text=True, errors="replace", start_new_session=True)
    expired = threading.Event()

    def stop() -> None:
        expired.set()
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    timer = threading.Timer(timeout, stop)
    timer.start()
    output = []
    try:
        for line in child.stdout:
            print(line, end="", flush=True)
            output.append(line)
        code = child.wait()
    finally:
        timer.cancel()
        child.stdout.close()
    return (TIMED_OUT if expired.is_set() and code else code), "".join(output)


def worth_retrying(code: int, output: str) -> bool:
    if code == TIMED_OUT:
        return True
    return not PERMANENT.search(output) and bool(TRANSIENT.search(output))


def push_with_retries(command: list[str], timeout: float, backoff: float) -> int:
    for attempt in range(1, ATTEMPTS + 1):
        code, output = push(command, timeout)
        if code == 0:
            return 0
        reason = (f"no result within {timeout:.0f} s" if code == TIMED_OUT
                  else next((line.strip() for line in reversed(output.splitlines()) if line.strip()), "no output"))
        retry = attempt < ATTEMPTS and worth_retrying(code, output)
        print(f"::{'warning' if retry else 'error'}::push attempt {attempt}/{ATTEMPTS} failed ({code}): {reason}", flush=True)
        if not retry:
            return code
        time.sleep(backoff * attempt)
    raise AssertionError("unreachable")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("image")
    parser.add_argument("--timeout", type=float, default=180, help="seconds per attempt")
    parser.add_argument("--backoff", type=float, default=5, help="seconds before the second attempt; doubled for the third")
    args = parser.parse_args()
    return push_with_retries(["docker", "push", args.image], args.timeout, args.backoff)


if __name__ == "__main__":
    sys.exit(main())
