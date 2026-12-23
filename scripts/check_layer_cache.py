"""Fail unless a `docker buildx build --progress=plain` log shows a build that reused every layer of its own.

For a build that differs from the cached one in the version only: the executable and the web files must both come from
the cache. BuildKit marks a reused step `CACHED`, or shows the download of its layers (`#N sha256:...`) when the build
needs them; a step it ran shows neither, or shows its own output (`#N 0.123 text`).
"""
from pathlib import Path
import re
import sys

JUDGED = {"builder RUN": r"builder \d+/\d+\] RUN ", "executable": r"\S+ \d+/\d+\] COPY --from=builder ",
          "web files": r"\S+ \d+/\d+\] COPY web "}


def uncached_steps(log: str) -> list[str]:
    """The judged steps that were not reused. Raises when the log lacks one of the kinds."""
    steps = dict(re.findall(r"^#(\d+) \[(.+)$", log, re.M))
    judged = {}
    for kind, pattern in JUDGED.items():
        found = {number: name for number, name in steps.items() if re.match(pattern, name)}
        if not found:
            raise ValueError(f"the log names no step for: {kind}")
        judged |= found
    reused = set(re.findall(r"^#(\d+) (?:CACHED\s*$|sha256:[0-9a-f]{64} )", log, re.M))
    ran = set(re.findall(r"^#(\d+) \d+\.\d+ ", log, re.M))
    return [name for number, name in judged.items() if number not in reused or number in ran]


def main() -> int:
    log = Path(sys.argv[1]).read_text(encoding="utf-8", errors="replace")
    missed = uncached_steps(log)
    compiled = len(re.findall(r"^#\d+ [\d.]+ +Compiling ", log, re.M))
    for name in missed:
        print(f"::error::not from the cache: {name[:160]}")
    print(f"every layer from the cache: {'no' if missed else 'yes'}; crates compiled: {compiled}")
    return 1 if missed or compiled else 0


if __name__ == "__main__":
    sys.exit(main())
