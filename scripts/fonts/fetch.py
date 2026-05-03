#!/usr/bin/env python3
"""Fetch Fraunces + Instrument Sans WOFF2s from Google Fonts and write
local @font-face declarations.

  python3 scripts/fonts/fetch.py

Outputs:
  priv/static/fonts/<family>-<style>-<subset>.woff2
  assets/css/_fonts.css   (@font-face block, @import'd by app.css)

Re-run when the font request changes (a new family, a new subset).
The CSS is bundled by Tailwind/Lightning CSS at asset build time, so
the @font-face declarations land in the same stylesheet payload as
the rest of the site styles — one request, not two.
"""

from __future__ import annotations

import re
import sys
import urllib.request
from pathlib import Path

CSS_URL = (
    "https://fonts.googleapis.com/css2"
    "?family=Fraunces:ital,opsz,wght,SOFT,WONK"
    "@0,9..144,300..900,0..100,0..1;1,9..144,300..900,0..100,0..1"
    "&family=Instrument+Sans:ital,wght@0,400..700;1,400..700"
    "&display=swap"
)
UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)

ROOT = Path(__file__).resolve().parents[2]
FONTS_DIR = ROOT / "priv" / "static" / "fonts"
CSS_OUT = ROOT / "assets" / "css" / "_fonts.css"
FONTS_DIR.mkdir(parents=True, exist_ok=True)
CSS_OUT.parent.mkdir(parents=True, exist_ok=True)

# Subsets we ship. Latin is non-negotiable; latin-ext covers diacritics
# common in EU names and place-names. Vietnamese is dropped — none of
# our copy or expected user content needs it.
KEEP_SUBSETS = {"latin", "latin-ext"}


def fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req) as resp:
        return resp.read()


def slug(family: str) -> str:
    return family.lower().replace(" ", "-")


def main() -> int:
    css = fetch(CSS_URL).decode("utf-8")

    # Each /* subset */ comment precedes one @font-face block. Pair
    # them so we know which subset each block covers.
    blocks = re.split(r"/\*\s*([\w-]+)\s*\*/\s*", css)
    # blocks = [pre, subset1, block1, subset2, block2, ...]
    out_blocks: list[str] = []

    for i in range(1, len(blocks), 2):
        subset = blocks[i].strip()
        block = blocks[i + 1].strip()

        if subset not in KEEP_SUBSETS:
            continue

        family_match = re.search(r"font-family:\s*'([^']+)'", block)
        style_match = re.search(r"font-style:\s*(\w+)", block)
        url_match = re.search(r"url\(([^)]+)\)", block)
        if not (family_match and style_match and url_match):
            print(f"skipping malformed block: {block!r}", file=sys.stderr)
            continue

        family = family_match.group(1)
        style = style_match.group(1)
        remote_url = url_match.group(1)

        local_name = f"{slug(family)}-{style}-{subset}.woff2"
        local_path = FONTS_DIR / local_name
        if not local_path.exists():
            print(f"  fetching {local_name}")
            local_path.write_bytes(fetch(remote_url))
        else:
            print(f"  cached   {local_name}")

        rewritten = block.replace(
            f"url({remote_url})",
            f"url('/fonts/{local_name}')",
        )
        out_blocks.append(f"/* {subset} */\n{rewritten}")

    output = "/* Self-hosted fonts. Regenerate with: python3 scripts/fonts/fetch.py */\n\n"
    output += "\n\n".join(out_blocks) + "\n"
    CSS_OUT.write_text(output)
    print(f"\nWrote {CSS_OUT.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
