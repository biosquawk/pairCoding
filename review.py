#!/usr/bin/env python3
"""Export FE, prodCode, testCode and docs as numbered Markdown files.

Run: python3 review.py (also works from another current directory).
Each part has at most 2,000 lines. Concatenate parts in numeric order to
recover the complete Markdown stream for each category.
Inspired by the owner's read-only reviewFixed.py: stable paths, complete payloads,
byte counts and SHA-256. No dependencies, model calls or truncation.
UTF-8 is preserved byte-for-byte; other files are included in full as Base64.
Symlinks and special files fail explicitly rather than reading outside the inputs.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
INPUTS = (
    "src", "scripts", "tests", "docs", "docker", "runtimes",
    "README.md", "ARCHITECTURE.md", "index.html", "start.sh",
    "package.json", "tsconfig.json", "vite.config.ts",
    "paircoach.config.json", "paircoach.runtime.json",
    "playwright.config.ts", ".c8rc.json", ".quality-policy.json", ".quality-runner.json",
)
CATEGORIES = ("FE", "prodCode", "testCode", "docs")
TEST_TOOLS = {
    "scripts/runtime-test.mjs", "scripts/runtime-test-policy.mjs",
    "scripts/coverage.mjs", "scripts/coverage-policy.mjs",
    "playwright.config.ts", ".c8rc.json", ".quality-policy.json", ".quality-runner.json",
}
MAX_LINES = 2_000
# Recognize older BE and paircoach parts so a fresh export replaces them too.
PART_NAME = re.compile(r"(?:paircoach|BE|FE|prodCode|testCode|docs)_[0-9]{2,}\.md")


def category(relative: str) -> str | None:
    path = PurePosixPath(relative)
    if path.suffix.lower() == ".md":
        return "docs"
    if path.parts[0] == "docs":
        return None
    if path.parts[0] == "tests" or relative in TEST_TOOLS:
        return "testCode"
    if path.parts[:2] in {("src", "server"), ("src", "shared")}:
        return "prodCode"
    if path.parts[0] == "src" or relative in {"index.html", "vite.config.ts"}:
        return "FE"
    return "prodCode"


def collect(root: Path) -> dict[str, list[tuple[str, bytes]]]:
    groups = {name: [] for name in CATEGORIES}
    for name in INPUTS:
        source = root / name
        if source.is_symlink():
            raise ValueError(f"Symlink cannot be exported: {source}")
        paths = sorted(source.rglob("*")) if source.is_dir() else [source]
        for file in paths:
            relative = file.relative_to(root).as_posix()
            group = category(relative)
            if group is None:
                continue
            info = file.lstat()
            if stat.S_ISDIR(info.st_mode):
                continue
            if not stat.S_ISREG(info.st_mode):
                raise ValueError(f"Symlink or special file cannot be exported: {file}")
            with file.open("rb") as stream:
                before = os.fstat(stream.fileno())
                raw = stream.read()
                after = os.fstat(stream.fileno())
            if (before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_ino, after.st_size, after.st_mtime_ns):
                raise ValueError(f"File changed during export: {file}; retry")
            groups[group].append((relative, raw))
    return groups


def render(name: str, entries: list[tuple[str, bytes]]) -> bytes:
    result = [f"# {name}\n\nExport: {len(entries)} files.\n\n".encode()]
    for relative, raw in entries:
        encoding, payload = "utf-8", raw
        try:
            raw.decode("utf-8")
            if b"\x00" in raw:
                raise ValueError("Binary NUL")
        except (UnicodeDecodeError, ValueError):
            encoding, payload = "base64", base64.b64encode(raw)
        fence = b"`" * max(3, 1 + max((len(m.group()) for m in re.finditer(rb"`+", payload)), default=0))
        metadata = {"path": relative, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                    "encoding": encoding, "payloadBytes": len(payload)}
        result.extend([
            f"## {json.dumps(relative, ensure_ascii=False)}\n\n".encode(),
            ("<!-- REVIEW_FILE " + json.dumps(metadata, ensure_ascii=False) + " -->\n").encode(),
            fence + (b"base64" if encoding == "base64" else b"text") + b"\n",
            payload, b"\n" + fence + b"\n<!-- REVIEW_END -->\n\n",
        ])
    return b"".join(result)


def export(root: Path = ROOT) -> list[dict]:
    inputs = collect(root)
    output = root / "export"
    if output.is_symlink():
        raise ValueError(f"Output directory must not be a symlink: {output}")
    output.mkdir(mode=0o700, exist_ok=True)
    previous_parts = {path for path in output.iterdir() if PART_NAME.fullmatch(path.name)}
    for path in previous_parts:
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Expected a regular output file: {path}")

    staging: list[tuple[Path, Path]] = []
    summaries = []
    try:
        for name, entries in inputs.items():
            lines = render(name, entries).splitlines(keepends=True)
            for number, start in enumerate(range(0, len(lines), MAX_LINES), start=1):
                part = lines[start:start + MAX_LINES]
                target = output / f"{name}_{number:02d}.md"
                with tempfile.NamedTemporaryFile(dir=output, prefix=".review-", delete=False) as stream:
                    temporary = Path(stream.name)
                    staging.append((temporary, target))
                    output_bytes = stream.write(b"".join(part))
                summaries.append({"output": str(target), "lines": len(part), "outputBytes": output_bytes})
                previous_parts.discard(target)
        if collect(root) != inputs:
            raise ValueError("Sources changed during export; retry")
        for temporary, target in staging:
            os.replace(temporary, target)
        for path in previous_parts:
            path.unlink()
    finally:
        for temporary, _ in staging:
            temporary.unlink(missing_ok=True)
    return summaries


def main() -> int:
    if len(sys.argv) != 1:
        print("Run without arguments: python3 review.py", file=sys.stderr)
        return 2
    try:
        for summary in export():
            print(json.dumps(summary, ensure_ascii=False))
        return 0
    except (OSError, ValueError) as error:
        print(f"review.py: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
