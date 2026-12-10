#!/usr/bin/env python3
"""Cargo target runner: record libtest results, mapped by binary debug information.

Cargo invokes this runner with the real test executable. Never infer execution
from a source inventory, --list, compilation, or an ignored test.
"""
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from xml.sax.saxutils import quoteattr


def source_locations(binary, names, root):
    """Match demangled test symbols, then resolve their addresses using DWARF."""
    symbols = subprocess.check_output(
        ["nm", "-S", "--defined-only", "--demangle", binary], text=True
    )
    by_name = {}
    for line in symbols.splitlines():
        fields = line.split(None, 3)
        if len(fields) != 4 or fields[2] not in ("t", "T"):
            continue
        address, size, _, symbol = fields
        # Rust v0 demangling can append a crate hash. Legacy symbols do not.
        symbol = re.sub(r"::h[0-9a-f]{16}$", "", symbol)
        name = re.sub(r"::\{closure#\d+\}$", "", symbol.partition("::")[2])
        if name in names:
            # Macro wrappers start in the macro crate. Sample their body line
            # tables too, including closures, to find the caller source.
            by_name.setdefault(name, []).extend(
                hex(int(address, 16) + offset)
                for offset in range(0, int(size, 16), 16)
            )
    pairs = [(name, address) for name, addresses in by_name.items() for address in addresses]
    if not pairs:
        return {}
    resolved = subprocess.run(
        ["addr2line", "-e", binary],
        input="".join(address + "\n" for _, address in pairs),
        text=True, capture_output=True, check=True,
    ).stdout.splitlines()
    locations = {}
    for (name, _), location in zip(pairs, resolved, strict=True):
        file = location.rsplit(":", 1)[0]
        path = Path(file)
        if not path.is_absolute():
            path = Path.cwd() / path
        try:
            relative = path.resolve().relative_to(root).as_posix()
        except ValueError:
            continue
        if relative.startswith("rust/") and relative.endswith(".rs"):
            locations.setdefault(name, set()).add(relative)
    return locations


def main():
    binary, *args = sys.argv[1:]
    root = Path(os.environ["GBRAIN_RUST_EVIDENCE_ROOT"]).resolve()
    out = Path(os.environ["GBRAIN_RUST_RECEIPT_DIR"])
    out.mkdir(parents=True, exist_ok=True)
    started = int(time.time())
    # The caller pins libtest's stable pretty format and disables ANSI output.
    process = subprocess.Popen([binary, *args], stdout=subprocess.PIPE, text=True)
    results = []
    summary = None
    for line in process.stdout:
        sys.stdout.write(line)
        match = re.fullmatch(r"test (.+) \.\.\. (ok|FAILED|ignored(?:, .*)?)\n", line)
        if match:
            name, status = match.groups()
            name = re.sub(r" - should panic$", "", name)
            results.append((name, "skip" if status.startswith("ignored") else status))
        match = re.search(r"test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;", line)
        if match:
            summary = tuple(map(int, match.groups()))
    code = process.wait()
    observed = (sum(s == "ok" for _, s in results), sum(s == "FAILED" for _, s in results), sum(s == "skip" for _, s in results))
    if summary is None or observed != summary:
        raise RuntimeError(f"incomplete libtest output from {binary}: {observed} != {summary}")
    if not results:
        return code
    locations = source_locations(binary, {name for name, _ in results}, root)
    cases = []
    for name, status in results:
        files = locations.get(name, set())
        if len(files) != 1:
            raise RuntimeError(f"test {name!r} has no unique debug source: {sorted(files)}")
        cases.append((next(iter(files)), name, status))
    identity = hashlib.sha256(str(Path(binary).resolve()).encode()).hexdigest()[:20]
    stem = out / f"cargo-{identity}"
    files = sorted({file for file, _, _ in cases})
    stem.with_suffix(".files").write_text("".join(f + "\n" for f in files))
    xml = ['<testsuites><testsuite name="cargo">']
    for file, name, status in cases:
        xml.append(f'<testcase file={quoteattr(file)} name={quoteattr(name)}>')
        if status == "FAILED":
            xml.append('<failure message="Cargo test failed"/>')
        elif status == "skip":
            xml.append('<skipped/>')
        xml.append('</testcase>')
    xml.append('</testsuite></testsuites>')
    stem.with_suffix(".junit.xml").write_text("\n".join(xml) + "\n")
    metadata = {
        "root": str(root), "lane": "rust-cargo", "kind": "primary", "arm": "rust",
        "run_id": os.environ["GITHUB_RUN_ID"], "run_attempt": os.environ["GITHUB_RUN_ATTEMPT"],
        "sha": os.environ["GITHUB_SHA"], "started": started, "exit": code,
    }
    stem.with_suffix(".receipt").write_text("".join(f"{k}={v}\n" for k, v in metadata.items()))
    print(f"cargo-evidence: {len(cases)} tests mapped to {len(files)} source files", flush=True)
    return code


if __name__ == "__main__":
    sys.exit(main())
