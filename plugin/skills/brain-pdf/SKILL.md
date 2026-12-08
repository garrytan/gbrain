---
name: brain-pdf
version: 0.2.0
description: |
  Render an existing GBrain page to a publication-quality PDF using gstack's
  `make-pdf` binary. Fetches the authoritative page from GBrain, strips private
  sections via `gbrain publish --markdown`, sanitizes unmapped emoji without
  dropping CJK or math symbols, keeps private temp files cleaned up, and leaves
  the brain page as source of truth. Not for exporting a full brain archive zip
  (use brain-export), importing a PDF into GBrain (use pdf-ingest), sharing web
  HTML (use publish), or converting arbitrary local Markdown files (use
  render-pdf).
triggers:
  - "make pdf from brain"
  - "brain pdf"
  - "convert brain page to pdf"
  - "render brain page as pdf"
  - "export brain page to pdf"
  - "turn this gbrain page into a pdf"
tools:
  - exec
  - read
mutating: false
writes_pages: false
proactive: on-request
when_to_use: "Use when the user asks: \"make pdf from brain\", \"brain pdf\", \"convert brain page to pdf\", \"render brain page as pdf\", \"export brain page to pdf\"."
---

# brain-pdf — Render a GBrain Page to Publication-Quality PDF

The brain page stays the source of truth; the PDF is a clean, stripped rendering of that page.

## Dedup (sharp boundaries)

| Request | Route |
|---|---|
| Render an existing GBrain page into a clean PDF | **brain-pdf** (this skill) |
| Convert a local non-brain Markdown file on disk into a PDF | `render-pdf` |
| Export an entire brain or folder as a portable archive/zip | `brain-export` |
| Ingest an external PDF file into GBrain notes | `pdf-ingest` |
| Publish a brain page as a password-protected HTML page | GBrain `publish` |

## What it needs

- **GBrain CLI** (`gbrain get`, `gbrain publish --markdown`) with access to the target page.
- **`make-pdf` binary (required):** resolved from `MAKE_PDF_BIN`, `GSKILLS_MAKE_PDF`, `PATH`, XDG data dir, or harness skill directories. Also requires its headless Chromium runtime (if `make-pdf` exits `4` reporting a missing browser, run `"$P" setup` once). If `make-pdf` is absent, stop and tell the user to install gstack or set `MAKE_PDF_BIN` / `GSKILLS_MAKE_PDF`.
- **Bash** (3.2+ on macOS or 4+ on Linux; on Windows use WSL or Git Bash) and **Python 3**.
- **Fonts:** `fonts-liberation` + `fonts-noto-cjk` (Debian/Ubuntu: `apt install fonts-liberation fonts-noto-cjk`; macOS: `brew install --cask font-liberation font-noto-sans-cjk`; minimum body 10pt, default 11pt, chrome 9pt).

## Workflow

1. Validate `SLUG` strictly (`^[a-z0-9][a-z0-9/_-]*$`, no `..`, no leading `/`) and read the **authoritative** page directly from GBrain (`gbrain get "$SLUG"`) so stale local checkouts never render older or unredacted revisions.
2. Strip structured private sections **first** via `gbrain publish --markdown` (never hand-strip). Note that `gbrain publish --markdown` removes structured blocks (frontmatter, Timeline, facts/takes, comments, private links) but does not inspect arbitrary body prose — have the user confirm body prose is safe for the target recipient before sharing externally. Let `make-pdf` extract the running header title from the rendered HTML `<h1>` (avoiding naive Markdown `#` regexes that misfire on code comments or raw links); only pass `--title` / `--author` when explicitly supplied by the user (rejecting values starting with `-`).
3. Strip only unmapped pictographic/emoji presentation blocks (preserving CJK Unified Ideographs, CJK Extension B, and mathematical alphanumerics), then assert non-empty text **after** sanitization.
4. Keep Chromium sandboxing enabled on desktops; pass `CONTAINER=1` **only** when running as root or inside a container.
5. Delete raw/intermediate temporary files via an `EXIT` trap while keeping the rendered PDF in `$OUT`.

## Invocation

```bash
#!/usr/bin/env bash
set -euo pipefail
SLUG="path/to/page"   # replace with verified slug
case "$SLUG" in
  ""|/*|*..*|*\\*) echo "invalid slug: $SLUG" >&2; exit 2 ;;
esac
[[ "$SLUG" =~ ^[a-z0-9][a-z0-9/_-]*$ ]] || { echo "invalid slug: $SLUG" >&2; exit 2; }

P=""
for cand in "${MAKE_PDF_BIN:-}" "${GSKILLS_MAKE_PDF:-}" "$(command -v make-pdf 2>/dev/null || true)" \
  "${XDG_DATA_HOME:-$HOME/.local/share}/gstack/make-pdf/dist/pdf" \
  "$HOME/.claude/skills/gstack/make-pdf/dist/pdf" \
  "$HOME/.codex/skills/gstack/make-pdf/dist/pdf" \
  "$HOME/.agents/skills/gstack/make-pdf/dist/pdf"; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then P="$cand"; break; fi
done
[ -n "$P" ] || { echo "make-pdf not found; install gstack or set MAKE_PDF_BIN" >&2; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/brain-pdf-XXXXXX")"
chmod 700 "$WORK"
trap 'rm -f "$WORK/get.md" "$WORK/page.md" "$WORK/clean.md" "$WORK/sanitized.md"' EXIT

# 1. Fetch authoritative page from GBrain (drop optional guest banner line)
gbrain get "$SLUG" > "$WORK/get.md" || { echo "Page $SLUG not found" >&2; exit 1; }
awk 'NR==1 && /^\[outside guest /{next} {print}' "$WORK/get.md" > "$WORK/page.md"

# 2. Strip private sections via gbrain publish --markdown (before extracting any title)
gbrain publish "$WORK/page.md" --markdown --out "$WORK/clean.md" || exit 1

# 3. Strip unmapped emoji blocks (preserving CJK + math symbols) and assert non-empty output
python3 - "$WORK/clean.md" "$WORK/sanitized.md" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
clean = re.sub(r"[\U0001F300-\U0001FAFF\u2600-\u26FF\u2700-\u27BF\uFE0F]", "", text)
open(sys.argv[2], "w", encoding="utf-8").write(clean)
PY
[ -n "$(tr -d '[:space:]' < "$WORK/sanitized.md")" ] || { echo "brain-pdf: nothing to render for $SLUG after removing private sections" >&2; exit 1; }

# 4. Render (NO --cover / --toc by default; make-pdf derives running header from rendered <h1>)
OUT="$WORK/$(basename "$SLUG").pdf"
ARGS=(generate "$WORK/sanitized.md" "$OUT")
if [ "$(id -u)" -eq 0 ] || [ -f /.dockerenv ]; then
  CONTAINER=1 "$P" "${ARGS[@]}" || { echo "brain-pdf: make-pdf failed for $SLUG; no PDF was written" >&2; exit 1; }
else
  "$P" "${ARGS[@]}" || { echo "brain-pdf: make-pdf failed for $SLUG; no PDF was written" >&2; exit 1; }
fi
[ -s "$OUT" ] || { echo "brain-pdf: make-pdf wrote no PDF for $SLUG" >&2; exit 1; }
echo "Rendered: $OUT"
```

### Optional flags (only when the user asks)

Pass validated non-flag-prefixed values inside `ARGS`:
- `--watermark DRAFT` for in-progress work
- `--cover --toc` only when explicitly requested
- `--title "<Title>" --author "<Author>"` only when the user explicitly provides them (reject values beginning with `-`)

## Contract

- **Inputs:** an existing GBrain page slug (`^[a-z0-9][a-z0-9/_-]*$`) and optional user-requested rendering flags.
- **Guarantees:** fetches the authoritative page from GBrain, strips private sections exclusively through `gbrain publish --markdown`, runs in a `0700` private temp dir, cleans up intermediates, and leaves the brain page as source of truth.

## Anti-Patterns

- Generating a PDF without first confirming the source brain page exists.
- Skipping `gbrain publish --markdown` or hand-stripping frontmatter, Timeline, or fact rows.
- Adding `--cover` or `--toc` by default when the user did not ask.
- Sending the rendered PDF to external recipients without confirming recipient and channel.

## When it fails

Follow the [agent operator protocol](../conventions/agent-operator-protocol.md) for any gbrain error `code`, exit code, `[AGENT]` block, or notice block. Specific to this skill:

- **`page_not_found`:** search by title via `gbrain search` before reporting the page missing.
- **Missing `make-pdf` binary:** this is a gstack dependency; tell the user to install gstack or set `MAKE_PDF_BIN` and never hand-roll a PDF.
- **Exit `4` from `make-pdf`:** headless browser runtime missing; run `"$P" setup` once and retry.

## Output Format

Deliver the `Rendered: <path>` PDF path alongside the source brain page slug. Confirm recipient and channel before sending the file outside this conversation.
