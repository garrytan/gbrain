---
name: brain-pdf
version: 0.1.0
description: Generate a publication-quality PDF from any brain page via the gstack make-pdf binary. Strips private sections the way gbrain publish does, sanitizes emoji, applies running headers and page numbers. Brain page is always the source of truth; PDF is a rendering.
triggers:
  - "make pdf from brain"
  - "brain pdf"
  - "convert brain page to pdf"
  - "publish this page as pdf"
  - "export brain page"
mutating: false
writes_pages: false
when_to_use: "Use when the user asks: \"make pdf from brain\", \"brain pdf\", \"convert brain page to pdf\", \"publish this page as pdf\", \"export brain page\"."
---

If a gbrain tool this skill names is not in your tool list, load it first: `request_tools {"tools":["<name>"]}` (one call takes several names).

# brain-pdf — Render a Brain Page to Publication-Quality PDF

> **Convention:** see [conventions/quality.md](../conventions/quality.md) for
> output rules. The PDF is a rendering — never the primary artifact. If a
> PDF exists, the source brain page exists behind it.

## The rule

The brain page is ALWAYS the source of truth. The PDF is a rendering of
it, never a standalone artifact. If a PDF exists somewhere, the brain
page must exist behind it.

## What this does

Renders a brain page (markdown with frontmatter) into a
publication-quality PDF using the gstack `make-pdf` binary. Output is
suitable for:

- Sharing a personalized book mirror as a file
- Delivering a strategic-reading playbook as a clean read
- Producing a briefing or report with running headers and page numbers
- Archiving a long-form essay in a portable format

## Prerequisite: gstack make-pdf

This skill depends on the gstack `make-pdf` binary at:

```
$HOME/.claude/skills/gstack/make-pdf/dist/pdf
```

The user must have gstack co-installed. If absent, the skill cannot run.
A future v0.26+ may bundle a fallback PDF renderer; for v0.25.1 gstack
is a soft prereq.

Verify it exists before invoking:

```bash
P="$HOME/.claude/skills/gstack/make-pdf/dist/pdf"
[ -x "$P" ] || { echo "make-pdf not installed; install gstack" >&2; exit 1; }
```

## Workflow

```
1. RESOLVE  → Confirm the brain page exists (gbrain get <slug>).
2. STRIP    → `gbrain publish --markdown` removes what `gbrain publish`
              removes: frontmatter, the Timeline, fact and takes blocks,
              comments, citations and brain links.
3. RENDER   → Invoke make-pdf with sane defaults (no --cover, no --toc).
4. DELIVER  → Hand the PDF to the requester via the agent's preferred
              channel (do not use raw `MEDIA:` tags on Telegram —
              they fail silently).
```

## Invocation

```bash
SLUG="path/to/page"
P="$HOME/.claude/skills/gstack/make-pdf/dist/pdf"

# 1. Confirm the page exists.
gbrain get "$SLUG" > /dev/null || { echo "Page $SLUG not found" >&2; exit 1; }

# 2. Get the raw markdown. Two paths: read from the brain repo (if user
#    syncs locally) OR ask gbrain for the body via the API.
#    Work files go in a private directory (mktemp -d makes it 0700), never a
#    fixed /tmp path another user could read or create first.
WORK=$(mktemp -d "${TMPDIR:-/tmp}/brain-pdf-XXXXXX") || exit 1
BRAIN_DIR=$(gbrain config get sync.repo_path 2>/dev/null || echo)
if [ -n "$BRAIN_DIR" ] && [ -f "$BRAIN_DIR/$SLUG.md" ]; then
  RAW="$BRAIN_DIR/$SLUG.md"
else
  RAW="$WORK/page.md"
  gbrain get "$SLUG" > "$WORK/get.md" || exit 1   # prints the page as markdown with frontmatter
  # A guest page opens with an attribution warning line before its frontmatter; drop it so the strip finds the frontmatter.
  awk 'NR==1 && /^\[outside guest /{next} {print}' "$WORK/get.md" > "$RAW"
fi

# 3. Strip private sections exactly as gbrain publish does. A page whose
#    frontmatter never closes is refused; stop and report it.
CLEAN="$WORK/clean.md"
gbrain publish "$RAW" --markdown --out "$CLEAN" || exit 1
[ -n "$(tr -d '[:space:]' < "$CLEAN")" ] || { echo "brain-pdf: nothing to render for $SLUG after removing private sections" >&2; exit 1; }

# 4. Render. NO --cover, NO --toc by default — they look corporate
#    and waste space. Add them only if explicitly requested.
#    Report success only when make-pdf succeeded and wrote the file.
OUT="$WORK/$(basename "$SLUG").pdf"
CONTAINER=1 "$P" generate "$CLEAN" "$OUT" || { echo "brain-pdf: make-pdf failed for $SLUG; no PDF was written" >&2; exit 1; }
[ -s "$OUT" ] || { echo "brain-pdf: make-pdf wrote no PDF for $SLUG" >&2; exit 1; }

echo "Rendered: $OUT"
```

`CONTAINER=1` is mandatory in containerized environments — it tells
Playwright to skip Chromium sandboxing. Harmless on bare-metal.

## Common patterns

```bash
# Default — clean PDF, no cover, no TOC
brain-pdf <slug>

# Draft watermark for in-progress work
CONTAINER=1 "$P" generate --watermark DRAFT "$CLEAN" "$OUT"

# Optional cover + TOC if the user explicitly asks
CONTAINER=1 "$P" generate --cover --toc "$CLEAN" "$OUT"

# Custom title + author override (otherwise pulled from frontmatter)
CONTAINER=1 "$P" generate --title "Custom Title" --author "Custom Author" "$CLEAN" "$OUT"
```

## Hardening notes

The calibrated routing prefix above is preserved from `v0.60.781.0`. The hardened operational workflow below incorporates all eval-loop safety gates and verified commands from `#11257`.

The brain page stays the source of truth; the PDF is a clean, stripped rendering of that page.

### Dedup (sharp boundaries)

| Request | Route |
|---|---|
| Render an existing GBrain page into a clean PDF | **brain-pdf** (this skill) |
| Convert a local non-brain Markdown file on disk into a PDF | `render-pdf` |
| Export an entire brain or folder as a portable archive/zip | `brain-export` |
| Ingest an external PDF file into GBrain notes | `pdf-ingest` |
| Publish a brain page as a password-protected HTML page | GBrain `publish` |

### What it needs

- **GBrain CLI** (`gbrain get`, `gbrain publish --markdown`) with access to the target page.
- **`make-pdf` binary (required):** resolved from `MAKE_PDF_BIN`, `GSKILLS_MAKE_PDF`, `PATH`, XDG data dir, or harness skill directories. Also requires its headless Chromium runtime (if `make-pdf` exits `4` reporting a missing browser, run `"$P" setup` once). If `make-pdf` is absent, stop and tell the user to install gstack or set `MAKE_PDF_BIN` / `GSKILLS_MAKE_PDF`.
- **Bash** (3.2+ on macOS or 4+ on Linux; on Windows use WSL or Git Bash) and **Python 3**.
- **Fonts:** `fonts-liberation` + `fonts-noto-cjk` (Debian/Ubuntu: `apt install fonts-liberation fonts-noto-cjk`; macOS: `brew install --cask font-liberation font-noto-sans-cjk`; minimum body 10pt, default 11pt, chrome 9pt).

### Workflow

1. Validate `SLUG` strictly (`^[a-z0-9][a-z0-9/_-]*$`, no `..`, no leading `/`) and read the **authoritative** page directly from GBrain (`gbrain get "$SLUG"`) so stale local checkouts never render older or unredacted revisions.
2. Strip structured private sections **first** via `gbrain publish --markdown` (never hand-strip). Note that `gbrain publish --markdown` removes structured blocks (frontmatter, Timeline, facts/takes, comments, private links) but does not inspect arbitrary body prose — have the user confirm body prose is safe for the target recipient before sharing externally. Let `make-pdf` extract the running header title from the rendered HTML `<h1>` (avoiding naive Markdown `#` regexes that misfire on code comments or raw links); only pass `--title` / `--author` when explicitly supplied by the user (rejecting values starting with `-`).
3. Map checklist indicators (`☐`/`☑`/`☒` -> `[ ]`/`[x]`) before stripping unmapped pictographic/emoji presentation blocks (preserving CJK Unified Ideographs, CJK Extension B, and mathematical alphanumerics), then assert non-empty text **after** sanitization.
4. Keep Chromium sandboxing enabled on desktops; pass `CONTAINER=1` **only** when running as root or inside a container.
5. Delete raw/intermediate temporary files via an `EXIT` trap while keeping the rendered PDF in `$OUT`.

### Invocation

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

# 3. Map checklist indicators to ASCII before stripping unmapped emoji blocks (preserving CJK + math symbols)
python3 - "$WORK/clean.md" "$WORK/sanitized.md" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
for glyph, repl in (("\u2610", "[ ]"), ("\u2611", "[x]"), ("\u2612", "[x]")):
    text = text.replace(glyph + "\uFE0F", repl).replace(glyph, repl)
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

#### Optional flags (only when the user asks)

Pass validated non-flag-prefixed values inside `ARGS`:
- `--watermark DRAFT` for in-progress work
- `--cover --toc` only when explicitly requested
- `--title "<Title>" --author "<Author>"` only when the user explicitly provides them (reject values beginning with `-`)

### Remote / Thin-Client Mode

- **Bind discovery and page read to one connection (federated-safe):** check transport once via `<root>/bin/gbrain whoami --json` (or MCP `whoami`). Never check MCP `whoami` and then call an ambient `gbrain get` on `PATH` (which can target a different local brain and silently render the wrong page). On federated multi-source connections, carry `(source_id, slug)` from discovery through read (`--source` / `source_id`) so an unqualified slug cannot resolve the wrong source. Either run both `whoami` and `get "$SLUG"` through the **same** verified absolute `<root>/bin/gbrain` launcher (recommended — it outputs canonical Markdown and handles paging automatically), OR on the same MCP connection call `get_page({ slug: "$SLUG", source_id, include_content: true })` and write **only** the returned Markdown `content` field to `"$WORK/page.md"` (never write the structured JSON response object; if the page exceeds the 256 KiB inline limit and returns an outline/window, fetch all revision-pinned windows to completion before publishing or stop — never render a partial window). When `transport` is `"oauth"` or `"legacy"` (a `gbrain connect` thin client), never probe local Postgres/PGLite or `~/.gbrain`; never infer host CLI authority from `transport === "stdio"` alone.
- **Skip host-only `gbrain config get` & handle quoted envelopes:** `gbrain config get sync.repo_path` (shown in the locked prefix above) is **host-only** (`requires_local_engine`, `fix.actor: "host_admin"`). Verify `get_page` via `available_operations` (when `whoami` omits `available_operations` on `legacy` or older hosts, check `gbrain://capabilities` / MCP `capabilities` or `scopes`), fetch authoritative Markdown on the bound connection, unwrap any server-declared `quoted` untrusted-content envelope before calling `gbrain publish "$WORK/page.md" --markdown --out "$WORK/clean.md"` (otherwise `gbrain publish` / `makeShareable` refuses the wrapped frontmatter with `invalid_frontmatter`), and render with local `make-pdf`.
- **Local renderer requirement:** `make-pdf`, its headless browser runtime, and Liberation/Noto CJK fonts must still be installed in the client environment; if absent, stop and report missing `make-pdf` rather than hand-rolling a PDF.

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
