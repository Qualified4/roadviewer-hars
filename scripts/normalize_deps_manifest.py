"""Write copies of Cargo.toml and Cargo.lock whose roadviewer-hars version is 0.0.0.

A release changes only that version in both files. The Dockerfile builds from these copies alone, so a version bump
keeps every builder layer cached and the image's version is HARS_VERSION. The originals are only read.
"""
import argparse
from pathlib import Path
import re
import tomllib

VERSION = "0.0.0"
# The package's own version line: the first one after its name, inside the same table.
PATTERNS = {
    "Cargo.toml": r'(?m)(^\[package\]\n(?:(?!\[).*\n)*?name = "roadviewer-hars"\n(?:(?!\[).*\n)*?version = ")[^"\n]+(?="$)',
    "Cargo.lock": r'(?m)(^\[\[package\]\]\nname = "roadviewer-hars"\nversion = ")[^"\n]+(?="$)',
}


def normalize(name: str, text: str) -> str:
    result, count = re.subn(PATTERNS[name], rf"\g<1>{VERSION}", text)
    if count != 1:
        raise SystemExit(f"{name}: expected exactly 1 roadviewer-hars version, found {count}")
    return result


def require_same_version(originals: dict[str, str]) -> None:
    """The copies hide a lock file left behind by a version bump, which `cargo build --locked` would have refused."""
    package = tomllib.loads(originals["Cargo.toml"])["package"]["version"]
    locked = [p["version"] for p in tomllib.loads(originals["Cargo.lock"])["package"] if p["name"] == "roadviewer-hars"]
    if locked != [package]:
        raise SystemExit(f"Cargo.lock has roadviewer-hars {locked}, Cargo.toml has {package}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path("."))
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.out.resolve() == args.root.resolve():
        raise SystemExit("--out must not be the repository root")
    originals = {name: (args.root / name).read_text(encoding="utf-8") for name in PATTERNS}
    require_same_version(originals)
    normalized = {name: normalize(name, text) for name, text in originals.items()}
    args.out.mkdir(parents=True, exist_ok=True)
    for name, text in normalized.items():
        (args.out / name).write_text(text, encoding="utf-8")


if __name__ == "__main__":
    main()
