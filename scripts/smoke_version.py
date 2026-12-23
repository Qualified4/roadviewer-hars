"""What a started image must answer about its version (used by container_smoke.py).

The executable is built without a version, so an image built with the wrong BUILD_VERSION still boots. Browsers keep
versioned assets for a year: every asset address must carry the version the image was built for.
"""
import json
from pathlib import Path
import re
import tomllib

ROOT = Path(__file__).resolve().parents[1]


def package_version(root: Path = ROOT) -> str:
    return tomllib.loads((root / "Cargo.toml").read_text(encoding="utf-8"))["package"]["version"]


def check_served_version(get, expected: str) -> None:
    """`get(path)` returns (HTTP status, body bytes)."""
    def text(path: str) -> str:
        status, body = get(path)
        assert status == 200, f"{path}: HTTP {status}"
        return body.decode("utf-8")

    running = json.loads(text("/health"))["version"]
    assert running == expected, f"/health names version {running}, expected {expected}"
    for path in ("/", "/assets/navigation.js"):
        source = text(path)
        served = set(re.findall(r"[?&]v=([^\"'&\s]+)", source))
        assert served == {expected}, f"{path} names asset versions {sorted(served)}, expected {expected}"
        assert "__VERSION__" not in source, f"{path} still has a version placeholder"
