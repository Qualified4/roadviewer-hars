"""Write copies of Cargo.toml and Cargo.lock whose roadviewer-hars version is 0.0.0.

A release changes only that version in both files. The Dockerfile builds the third-party crates from these copies,
so that layer keeps its cache key until a dependency, feature or profile changes. The originals are only read.
"""
import argparse
from pathlib import Path
import re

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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path("."))
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.out.resolve() == args.root.resolve():
        raise SystemExit("--out must not be the repository root")
    normalized = {name: normalize(name, (args.root / name).read_text(encoding="utf-8")) for name in PATTERNS}
    args.out.mkdir(parents=True, exist_ok=True)
    for name, text in normalized.items():
        (args.out / name).write_text(text, encoding="utf-8")


if __name__ == "__main__":
    main()
