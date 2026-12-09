---
name: company-brainify
version: 1.0.0
audience: owner
description: >
  Extract a sanitized shared team/company brain from a personal brain.
  Strips internal ratings, compensation, performance assessments, retention
  and political dynamics from pages, takes, and facts across the full scan
  scope (people, companies, meetings, dailies, cross-references — not just
  people/), verifies with grep + retrieval passes, and purges sensitive git
  history behind the data-loss-gate confirmation card. Also runs as a
  report-only re-audit on an existing shared brain.
triggers:
  - "company brain"
  - "team brain"
  - "brainify"
  - "sanitize the brain"
  - "share my brain with the team"
  - "strip sensitive data from the brain"
  - "scrub employee data"
  - "audit the shared brain"
  - "make the brain safe to share"
mutating: true
writes_pages: true
writes_to:
  - people/
  - companies/
  - meetings/
  - daily/
  - projects/
  - analysis/
# Brain-first in its native form: Phase-1 discovery runs through gbrain
# retrieval (query/search/takes search/recall), and every edit is grounded
# in a full read of the actual page. writes_to lists the scan scope the
# skill edits IN PLACE — it does not create new pages there, except the
# deletion-log entry under daily/ required by data-loss-gate Step 4.
brain_first: true
when_to_use: "Use when the user asks: \"company brain\", \"team brain\", \"brainify\", \"sanitize the brain\", \"share my brain with the team\"."
---

# company-brainify — Personal → Team-Brain Sanitization

> **Conventions:** [brain-first](../conventions/brain-first.md) (discovery runs
> through the brain's retrieval; greps only triage),
> [test-before-bulk](../conventions/test-before-bulk.md) (sanitize 3-5 files,
> read them, then ramp: a bad bulk pass looks done and isn't),
> [regex-discipline](../conventions/regex-discipline.md) ("is this sensitive?"
> is the model's per-file judgment; patterns never judge) and
> [_brain-filing-rules.md](../_brain-filing-rules.md) (edits stay in the page's
> directory; the deletion log is date-keyed under `daily/`).

## The Problem

A personal brain holds company knowledge next to internal assessments,
compensation, management strategy and candid opinions about colleagues. A
shared team brain built from it (topology: `docs/architecture/brains-and-sources.md`)
keeps the knowledge and drops the sensitive metadata. Clean working-tree files
are NOT enough: git history keeps every pre-sanitization version, and
takes/facts carry evaluative claims outside the prose. This skill covers all
three surfaces: pages, takes/facts, and history.

## When to Use

Connecting or indexing an existing company repository without editing it is not
sanitization. For “connect our company brain” or “import an existing company
brain,” use the migrate (host-side) company workflow. On the trusted brain host,
start with `gbrain sources inspect <path> --profile company-brain`; follow
`docs/guides/company-brain-ingestion.md` for destination preview and approval.
Do not strip metadata or purge history merely to make an existing repository
searchable.

- Standing up a shared company brain from a founder/exec's personal brain
- Auditing an existing shared brain for sensitive content that shouldn't be there
- Onboarding new team members to a brain repo that must be verified clean first
- Periodic hygiene pass on a shared brain that re-accumulates sensitive data

## What Gets Removed

### Always strip (non-negotiable)

| Category | Examples |
|----------|----------|
| **Internal scores/ratings** | `score:`, `rating:`, `skill:`, or any vertical-specific `*_score:` frontmatter field; any numeric rating of a person |
| **Compensation** | Salary, equity, carry, option grants, comp changes, retention packages |
| **Performance assessments** | Strengths/weaknesses sections about employees, "at risk" flags, underperformance mentions, "picking up slack" references |
| **Departure/retention** | Who's considering leaving, who was convinced to stay, departure rumors, retention conversations |
| **Management strategy** | How-to-manage-someone sections, "the hard conversation" notes, scope/title management plans |
| **Internal political dynamics** | Who doesn't like whom, who's nervous about whom, adversarial relationships, power dynamics |
| **Personal PII** | Phone numbers, personal email addresses, home addresses, family or medical details, personal legal matters, personal-life details |
| **Takes/facts** | Any take or fact referencing the above categories — performance, comp, retention, weakness, management risk. Fact rows are DELETED from the page's Facts fence, never merely expired with `gbrain forget` |

### Always keep

| Category | Examples |
|----------|----------|
| **Professional identity** | Name, role, title, work email, LinkedIn |
| **What they're building** | Current projects, product work, technical contributions |
| **Career arc** | Prior companies, education, professional background (public info) |
| **Professional beliefs** | Their views on technology, strategy, product philosophy |
| **Timeline of work** | Meeting attendance, project milestones, launches (factual, not evaluative) |
| **Skills/expertise** | Technical capabilities, domain knowledge |

## Scan Scope — Wider Than people/

Sensitive content leaks far beyond people pages. The scan scope is:

- `people/` — the primary surface (frontmatter fields, assessment sections)
- `meetings/` — transcripts and minutes with candid assessments
- `daily/` — daily notes referencing comp/performance/retention conversations
- `companies/`, `projects/`, `analysis/` — cross-references to removed content
- **Takes** — evaluative claims in page takes fences (`gbrain takes search`)
- **Facts** — hot-memory facts (`gbrain recall --grep`)
- **Back-links** — after edits, `gbrain check-backlinks check` confirms no page
  still points at removed sections

A pass that only covers `people/` will certify a brain that still leaks.

## Hardening notes

The calibrated routing prefix above is preserved from `v0.60.781.0`. The hardened operational workflow below incorporates all eval-loop safety gates and verified commands from `#11257`.

Audit or turn a personal brain into a clean shared team brain without leaking
compensation, performance evaluations, retention risks, or private PII.

### Choose Mode First (Entry Gate)

Pick ONE mode before running any command:

1. **`report-only` (read-only audit):** Run Phases 1, 2, and 4 against the
   existing shared brain (via its dedicated `TEAM_BRAIN_HOME`), emit findings,
   and **STOP without editing or pushing anything**.
2. **`new-export` (default for standing up a new team brain):** Read ONLY
   company-scoped pages from the personal brain, sanitize inside a private
   `0700` staging copy (never mutating the personal brain), verify clean, and
   push a single-commit export to a verified-empty team remote (Phase 5 Path A).
3. **`remediate-existing` (cleaning an already-shared repo):** Work ONLY on
   a verified shared checkout + dedicated `TEAM_BRAIN_HOME`, sanitize into
   `$STAGING`, verify clean, and follow [HISTORY-PURGE.md](HISTORY-PURGE.md).

*Redirect:* To connect an already-clean company repo without sanitizing, use
`migrate`.

### Prerequisites

```bash
for bin in gbrain git rsync realpath; do
  command -v "$bin" >/dev/null || { echo "missing required tool: $bin"; exit 1; }
done
command -v sha256sum >/dev/null || command -v shasum >/dev/null || { echo "missing sha256sum/shasum"; exit 1; }
# Required only for remediate-existing (HISTORY-PURGE.md):
# command -v git-filter-repo >/dev/null || echo "install git-filter-repo before HISTORY-PURGE.md"
```

- **Dedicated `TEAM_BRAIN_HOME` (for `report-only`, `remediate-existing`, and Phase 5 handoff):**
  Initialize a separate profile outside your personal home (e.g.
  `export TEAM_BRAIN_HOME="$HOME/.gbrain-team"`; clone the shared repo, then
  `GBRAIN_HOME="$TEAM_BRAIN_HOME" gbrain init --pglite --non-interactive` and
  configure its `sync.repo_path` to the shared checkout).
- **Optional companion skills:** `data-loss-gate` (card format embedded inline),
  `cron-scheduler` (optional Phase 6 weekly read-only audit).

### Sensitivity Policy (What Must Never Ship)

Strip ALL of the following from every exported page, frontmatter, take, and
timeline entry (regex triages; a full per-file read of every shipped file
decides):
- **Compensation & equity:** salary, bonus, raise, equity %, carry, cap-table
  details, offer terms.
- **Performance & management risk:** ratings, scores, performance improvement
  plans, probation, firing discussions, "struggling", "picking up slack",
  candid weaknesses.
- **Retention & departures:** considering leaving, flight risk, departure
  rumors, counter-offers.
- **Private personal life & PII:** health/medical notes, family details, home
  addresses, personal phone numbers, credentials, private diary entries.
- **Never use `gbrain forget` for sanitization:** it leaves Markdown intact.
  Delete the underlying Markdown row/section and run `gbrain sync --source <id> --no-pull` (or `gbrain sync trigger --source <id>` when autopilot is live) then `gbrain sweep --once`.

### Run Setup (Run-Specific Env File — No Mutable Singleton)

Write a **run-specific** env file `BRAINIFY_RUN_ENV="$RUN_DIR/env.sh"` (mode
`0600`) inside an exclusive `0700` run directory — **never** a shared mutable
singleton pointer — so concurrent or interleaved runs for different companies
can never overwrite each other's staging path, manifest, or remote binding
(note: `GBRAIN_HOME` is the parent directory whose `.gbrain/` holds config;
default is `$HOME`):

```bash
set -euo pipefail
MODE="${MODE:-new-export}"   # report-only | new-export | remediate-existing
PROFILE_HOME="${GBRAIN_HOME:-$HOME}"
CONFIG_DIR="$PROFILE_HOME/.gbrain"
PERSONAL_REAL="$(realpath "$(GBRAIN_HOME="$PROFILE_HOME" gbrain config get sync.repo_path)")"
PERSONAL_ORIGIN="$(git -C "$PERSONAL_REAL" remote get-url origin 2>/dev/null || true)"

if [ "$MODE" = "new-export" ]; then
  : "${COMPANY_SLUG:?set COMPANY_SLUG (e.g. acme-corp) before running new-export}"
  SOURCE_REPO="$PERSONAL_REAL"
  QUERY_HOME="$PROFILE_HOME"
  TEAM_BRAIN_HOME="${TEAM_BRAIN_HOME:-}"
  SHARED_REPO_URL="${SHARED_REPO_URL:-}"
else
  COMPANY_SLUG="${COMPANY_SLUG:-}"
  : "${TEAM_BRAIN_HOME:?set TEAM_BRAIN_HOME to the team brain GBrain home}"
  SOURCE_REPO="$(realpath "$(GBRAIN_HOME="$TEAM_BRAIN_HOME" gbrain config get sync.repo_path)")"
  [ "$SOURCE_REPO" != "$PERSONAL_REAL" ] || { echo "TEAM_BRAIN_HOME points at personal repo — ABORT"; exit 1; }
  QUERY_HOME="$TEAM_BRAIN_HOME"
  SHARED_REPO_URL="${SHARED_REPO_URL:-$(git -C "$SOURCE_REPO" remote get-url origin 2>/dev/null || true)}"
fi
SOURCE_REV="$(git -C "$SOURCE_REPO" rev-parse HEAD 2>/dev/null || true)"

STATE_ROOT="$CONFIG_DIR/backups"
RUN_ID="$(date -u +%Y%m%d-%H%M%SZ)-$$-$RANDOM"
RUN_DIR="$STATE_ROOT/brainify-$RUN_ID"
(umask 077; mkdir -p "$STATE_ROOT" && mkdir "$RUN_DIR" && mkdir -p "$RUN_DIR/meta" "$RUN_DIR/staging")
BRAINIFY_RUN_ENV="$RUN_DIR/env.sh"

# One canonical sensitive regex shared across Phases 1, 2, and 4 (avoids false-matching "pipeline")
SENSITIVE_RE='salary|equity|carry|comp change|bonus|departure|considering leaving|flight risk|retention|underperform|picking up slack|performance review|performance improvement plan|management risk|hard conversation|nervou|score: *[0-9]|firing|fired|probation|weakness|home address|wife|medical|diagnos|lawsuit|custody'
SCAN_DIRS="people meetings daily companies projects analysis"

(umask 077; cat > "$BRAINIFY_RUN_ENV" <<EOF
BRAINIFY_RUN_ENV=$(printf '%q' "$BRAINIFY_RUN_ENV")
RUN_ID=$(printf '%q' "$RUN_ID")
MODE=$(printf '%q' "$MODE")
COMPANY_SLUG=$(printf '%q' "$COMPANY_SLUG")
PROFILE_HOME=$(printf '%q' "$PROFILE_HOME")
PERSONAL_REAL=$(printf '%q' "$PERSONAL_REAL")
PERSONAL_ORIGIN=$(printf '%q' "$PERSONAL_ORIGIN")
SOURCE_REPO=$(printf '%q' "$SOURCE_REPO")
SOURCE_REV=$(printf '%q' "$SOURCE_REV")
QUERY_HOME=$(printf '%q' "$QUERY_HOME")
RUN_DIR=$(printf '%q' "$RUN_DIR")
STAGING=$(printf '%q' "$RUN_DIR/staging")
SCOPE_FILE=$(printf '%q' "$RUN_DIR/meta/scope.txt")
CANDIDATES_FILE=$(printf '%q' "$RUN_DIR/meta/candidates.txt")
TRIAGE_FILE=$(printf '%q' "$RUN_DIR/meta/triage.txt")
EXPORT_LIST=$(printf '%q' "$RUN_DIR/meta/export-list.txt")
REVIEW_MANIFEST=$(printf '%q' "$RUN_DIR/meta/reviewed.sha256")
SCAN_DIRS=$(printf '%q' "$SCAN_DIRS")
SENSITIVE_RE=$(printf '%q' "$SENSITIVE_RE")
EOF
printf 'if [ -z "${TEAM_BRAIN_HOME:-}" ]; then TEAM_BRAIN_HOME=%q; fi\n' "$TEAM_BRAIN_HOME" >> "$BRAINIFY_RUN_ENV"
printf 'if [ -z "${SHARED_REPO_URL:-}" ]; then SHARED_REPO_URL=%q; fi\n' "$SHARED_REPO_URL" >> "$BRAINIFY_RUN_ENV"
cat >> "$BRAINIFY_RUN_ENV" <<'EOF'
norm_url() {
  printf '%s' "$1" | sed -E 's#/*$##; s#\.git$##; s#^(ssh|https?)://([^@]+@)?##; s#^[^@]+@([^:]+):#\1/#; s#^([^:/]+):22/#\1/#' | tr '[:upper:]' '[:lower:]'
}
hash_one() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi; }
verify_manifest() { if command -v sha256sum >/dev/null; then sha256sum -c "$1" --quiet; else shasum -a 256 -c "$1" >/dev/null; fi; }
EOF
)
echo "Run initialized: $RUN_DIR (BRAINIFY_RUN_ENV=$BRAINIFY_RUN_ENV)"
```

---

### Phase 1: Separate Export Scope from Sensitivity Candidates

Keep **two separate lists** so non-company personal pages mentioning salary or
medical topics are **never** pulled into a `new-export` staging list:
- `$SCOPE_FILE`: intended pages to audit/export (company-tagged pages in
  `new-export`; ALL tracked `.md` files in `report-only` / `remediate-existing`).
- `$CANDIDATES_FILE`: sensitive hits from retrieval + keyword sweeps (used
  ONLY to prioritize triage via intersection with `$SCOPE_FILE`).

```bash
set -euo pipefail
: "${BRAINIFY_RUN_ENV:?set BRAINIFY_RUN_ENV from Run Setup}"
source "$BRAINIFY_RUN_ENV"
cd "$SOURCE_REPO"
(umask 077; : > "$SCOPE_FILE"; : > "$CANDIDATES_FILE")

if [ "$MODE" = "new-export" ]; then
  # 1a. Company export scope ONLY (across all 6 directories, quoted or unquoted company frontmatter)
  for d in $SCAN_DIRS; do
    if [ -d "$d" ]; then
      grep -rli -E "^company:[[:space:]]*['\"]?${COMPANY_SLUG}['\"]?[[:space:]]*$" "$d" --include="*.md" 2>/dev/null >> "$SCOPE_FILE" || true
    fi
  done
else
  # 1b. Existing shared repo: inventory ALL tracked Markdown files (quotePath=false preserves non-ASCII names) + flag non-MD files
  git -c core.quotePath=false ls-files '*.md' > "$SCOPE_FILE"
  git -c core.quotePath=false ls-files | grep -vE '\.md$' > "$RUN_DIR/meta/non-md-files.txt" || true
  if [ -s "$RUN_DIR/meta/non-md-files.txt" ]; then
    echo "WARNING: non-Markdown files exist in shared repo (must be explicitly audited or excluded):"
    cat "$RUN_DIR/meta/non-md-files.txt"
  fi
fi

# 2. Retrieval sensitivity discovery (strictly bound to QUERY_HOME; record slug paths in $CANDIDATES_FILE only without dumping sensitive bodies)
if [ "$MODE" != "new-export" ]; then
  for q in "compensation, equity, or salary discussions about team members" \
           "performance concerns, underperformance, or who is struggling" \
           "considering leaving, retention conversations, departure rumors" \
           "family, health, home address, or personal life"; do
    if ! q_out="$(GBRAIN_HOME="$QUERY_HOME" gbrain query "$q" --limit 50 --json)"; then
      echo "WARNING: gbrain query failed on $QUERY_HOME (do not treat as zero hits)" >&2; exit 1
    fi
    printf '%s' "$q_out" | python3 -c 'import json,sys; d=json.load(sys.stdin); rows=d if isinstance(d,list) else d.get("results",[]); print("\n".join(str(r.get("slug",""))+".md" for r in rows if isinstance(r,dict) and r.get("slug")))' >> "$CANDIDATES_FILE"
  done
fi

# 3. Keyword sweep into $CANDIDATES_FILE across all 6 directories
for d in $SCAN_DIRS; do
  if [ -d "$d" ]; then
    grep -rli -E "$SENSITIVE_RE" "$d" --include="*.md" 2>/dev/null >> "$CANDIDATES_FILE" || true
  fi
done
(umask 077; LC_ALL=C sort -u "$SCOPE_FILE" -o "$SCOPE_FILE"; LC_ALL=C sort -u "$CANDIDATES_FILE" -o "$CANDIDATES_FILE")
printf 'Scope files: %s | Sensitivity candidates: %s\n' "$(wc -l < "$SCOPE_FILE")" "$(wc -l < "$CANDIDATES_FILE")"
```

Review `$SCOPE_FILE` with the user (adding any company docs without a
`company:` header and excluding any personal-only pages).

---

### Phase 2: Triage Sensitivity

```bash
set -euo pipefail
: "${BRAINIFY_RUN_ENV:?set BRAINIFY_RUN_ENV from Run Setup}"
source "$BRAINIFY_RUN_ENV"
cd "$SOURCE_REPO"
(umask 077; : > "$TRIAGE_FILE")
while IFS= read -r f; do
  if [ -f "$f" ]; then
    hits=$(grep -c -i -E "$SENSITIVE_RE" "$f" 2>/dev/null || true)
    if [ "${hits:-0}" -gt 0 ]; then
      printf '%s %s\n' "$hits" "$f"
    fi
  fi
done < "$SCOPE_FILE" | sort -rn > "$TRIAGE_FILE"
head -n 30 "$TRIAGE_FILE"
```

**STOP before Phase 3 if `MODE=report-only`:** skip straight to Phase 4
(read-only triage + retrieval check on `$SOURCE_REPO`), emit a triage report
noting that full-file Phase 3 reading was not run (never mark a `report-only`
run `CLEAN` without full-file review), and exit.

---

### Phase 3: Sanitize in Private `$STAGING` (Test 3–5 Files First)

```bash
set -euo pipefail
: "${BRAINIFY_RUN_ENV:?set BRAINIFY_RUN_ENV from Run Setup}"
source "$BRAINIFY_RUN_ENV"
[ "$MODE" != "report-only" ] || { echo "report-only skips Phase 3"; exit 0; }
[ -d "$STAGING" ] || { echo "STAGING missing — ABORT"; exit 1; }
if [ "$MODE" = "new-export" ]; then
  (umask 077; grep -E '^(people|meetings|daily|companies|projects|analysis)/.*\.md$' "$SCOPE_FILE" | LC_ALL=C sort -u > "$EXPORT_LIST")
else
  # Preserve ALL tracked .md paths in an existing shared repo (including media/, concepts/, inbox/)
  (umask 077; grep -E '\.md$' "$SCOPE_FILE" | LC_ALL=C sort -u > "$EXPORT_LIST")
fi
[ -s "$EXPORT_LIST" ] || { echo "EXPORT_LIST empty — ABORT"; exit 1; }
# Refuse symlinks or out-of-root paths before copying into $STAGING
while IFS= read -r f; do
  [ ! -L "$SOURCE_REPO/$f" ] || { echo "symlink refused in export list: $f — ABORT"; exit 1; }
  case "$(realpath "$SOURCE_REPO/$f")" in "$SOURCE_REPO/"*) ;; *) echo "path escapes SOURCE_REPO: $f — ABORT"; exit 1 ;; esac
done < "$EXPORT_LIST"
rsync -a --no-links --files-from="$EXPORT_LIST" "$SOURCE_REPO/" "$STAGING/"
cd "$STAGING"
```

1. **Present the Phase 3 confirmation card** (file count, mode, staging path
   `$STAGING`, top triage files) and wait for explicit user approval.
2. **Pilot 3–5 high-hit files** using your file-edit tool inside `$STAGING`,
   show the diff, and confirm the redaction bar before editing the rest.
3. **Read EVERY file on `$EXPORT_LIST`** (including zero-hit files), delete
   any file that became empty or sensitive-only (removing it from `$EXPORT_LIST`),
   and lock SHA-256 hashes portably (Linux + macOS):

```bash
set -euo pipefail
: "${BRAINIFY_RUN_ENV:?set BRAINIFY_RUN_ENV from Run Setup}"
source "$BRAINIFY_RUN_ENV"
cd "$STAGING"
(umask 077; : > "$REVIEW_MANIFEST")
while IFS= read -r f; do
  hash_one "$f" >> "$REVIEW_MANIFEST"
done < "$EXPORT_LIST"
MANIFEST_SHA256="$(hash_one "$REVIEW_MANIFEST" | awk '{print $1}')"
echo "Review manifest locked: $REVIEW_MANIFEST (MANIFEST_SHA256=$MANIFEST_SHA256)"
```

---

### Phase 4: Verify Clean (Mode-Aware Grep + Isolated Retrieval)

```bash
set -euo pipefail
: "${BRAINIFY_RUN_ENV:?set BRAINIFY_RUN_ENV from Run Setup}"
source "$BRAINIFY_RUN_ENV"
TARGET_DIR="$STAGING"
if [ "$MODE" = "report-only" ]; then TARGET_DIR="$SOURCE_REPO"; fi
cd "$TARGET_DIR"

if [ "$MODE" != "report-only" ]; then
  verify_manifest "$REVIEW_MANIFEST"
fi

# 1. Unified sensitivity + personal-PII sweeps across ALL .md files in $TARGET_DIR (including daily/)
grep -rni -E "$SENSITIVE_RE" . --include="*.md" || true
# Personal email addresses outside company domain (replace @acme-example.com with the company's domain)
grep -rn -oE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' . --include="*.md" | grep -v -i '@acme-example\.com$' || true
# Phone numbers across all scanned folders (including daily/)
grep -rn -E '(^|[^0-9])(\+?1[-. ]?)?(\([0-9]{3}\)|[0-9]{3})[-. ][0-9]{3}[-. ][0-9]{4}([^0-9]|$)' people/ meetings/ daily/ companies/ projects/ analysis/ 2>/dev/null || true

# 2. Isolated retrieval check on a disposable copy of $TARGET_DIR (never mutates $STAGING)
VERIFY_DIR="$RUN_DIR/verify-sandbox"
rm -rf "$VERIFY_DIR"
(umask 077; mkdir -p "$VERIFY_DIR/home" "$VERIFY_DIR/repo")
rsync -a --exclude='.git' "$TARGET_DIR/" "$VERIFY_DIR/repo/"

# Isolate verifier completely from ambient DB URLs and embedding/LLM API keys (zero live-DB mutation, zero egress)
(
  unset GBRAIN_DATABASE_URL DATABASE_URL GBRAIN_REMOTE_URL OPENAI_API_KEY VOYAGE_API_KEY ANTHROPIC_API_KEY OPENROUTER_API_KEY
  export GBRAIN_HOME="$VERIFY_DIR/home"
  gbrain init --pglite --no-embedding --non-interactive
  [ "$(gbrain config get engine)" = "pglite" ] || { echo "verifier engine is not pglite — ABORT"; exit 1; }
  case "$(gbrain config get database_path)" in "$VERIFY_DIR/home/"*) ;; *) echo "verifier DB path outside sandbox — ABORT"; exit 1 ;; esac
  gbrain import "$VERIFY_DIR/repo" --no-embed
  gbrain sync --no-pull --no-embed && gbrain sweep --once

  # Positive control MUST return >=1 structured match before trusting empty leak queries:
  : "${CLEAN_CONTROL_QUERY:?set CLEAN_CONTROL_QUERY to a known clean company term}"
  CTRL_COUNT="$(gbrain query "$CLEAN_CONTROL_QUERY" --limit 5 --json | python3 -c 'import json,sys; d=json.load(sys.stdin); rows=d if isinstance(d,list) else d.get("results",[]); print(len(rows))')"
  [ "${CTRL_COUNT:-0}" -ge 1 ] || { echo "positive control query returned 0 rows — index verification invalid, ABORT"; exit 1; }

  # Four negative leak queries (keyless keyword-only by default; require explicit consent before enabling external embeddings)
  gbrain query "compensation, salary, or equity" --limit 10
  gbrain query "who is underperforming or at risk of leaving" --limit 10
  gbrain query "family, health, home address, or personal life" --limit 10
  gbrain takes search "weakness" --limit 20
)
rm -rf "$VERIFY_DIR"
```

If `MODE=report-only`, emit the report below and **EXIT HERE**.

---

### Phase 5: Publish & Hand Off

#### Path A — Fresh Export to a Verified-Empty Team Repo (`new-export`)

**STOP before pushing:** verify `TEAM_REPO_URL` is NOT the personal remote and
is completely empty, present an explicit approval summary binding **all three**
of `(APPROVED_RUN_ENV, APPROVED_MANIFEST_SHA256, APPROVED_TEAM_REPO_URL)`
alongside `RUN_ID`, `COMPANY_SLUG`, repo visibility, file count, and Phase 4
results:

```text
EXPORT PUBLISH — Approval Required
  RUN_ID:                   $RUN_ID
  COMPANY_SLUG:             $COMPANY_SLUG
  APPROVED_RUN_ENV:         $BRAINIFY_RUN_ENV
  APPROVED_MANIFEST_SHA256: $MANIFEST_SHA256
  APPROVED_TEAM_REPO_URL:   $TEAM_REPO_URL
```

Wait for explicit confirmation, then pass all three approved bindings into the
push command (refuses loudly if any of the three differ):

```bash
set -euo pipefail
: "${BRAINIFY_RUN_ENV:?set BRAINIFY_RUN_ENV from Run Setup}"
: "${APPROVED_RUN_ENV:?set APPROVED_RUN_ENV from the approved Phase 5 summary}"
: "${APPROVED_MANIFEST_SHA256:?set APPROVED_MANIFEST_SHA256 from the approved Phase 5 summary}"
: "${APPROVED_TEAM_REPO_URL:?set APPROVED_TEAM_REPO_URL from the approved Phase 5 summary}"
: "${TEAM_REPO_URL:?set TEAM_REPO_URL to the new empty team repository URL}"
CALLED_RUN_ENV="$(realpath "$BRAINIFY_RUN_ENV")"
EXPECTED_RUN_ENV="$(realpath "$APPROVED_RUN_ENV")"
[ "$CALLED_RUN_ENV" = "$EXPECTED_RUN_ENV" ] || { echo "BRAINIFY_RUN_ENV mismatch ($CALLED_RUN_ENV != $EXPECTED_RUN_ENV) — ABORT"; exit 1; }
source "$BRAINIFY_RUN_ENV"
[ "$(realpath "$BRAINIFY_RUN_ENV")" = "$EXPECTED_RUN_ENV" ] || { echo "sourced BRAINIFY_RUN_ENV mismatch ($BRAINIFY_RUN_ENV != $EXPECTED_RUN_ENV) — ABORT"; exit 1; }
[ "$TEAM_REPO_URL" = "$APPROVED_TEAM_REPO_URL" ] || { echo "TEAM_REPO_URL exact mismatch ($TEAM_REPO_URL != $APPROVED_TEAM_REPO_URL) — ABORT"; exit 1; }
if [ -n "$PERSONAL_ORIGIN" ] && [ "$(norm_url "$APPROVED_TEAM_REPO_URL")" = "$(norm_url "$PERSONAL_ORIGIN")" ]; then
  echo "TEAM_REPO_URL matches personal brain origin — ABORT"; exit 1
fi
ACTUAL_MANIFEST_SHA256="$(hash_one "$REVIEW_MANIFEST" | awk '{print $1}')"
[ "$ACTUAL_MANIFEST_SHA256" = "$APPROVED_MANIFEST_SHA256" ] || { echo "MANIFEST_SHA256 mismatch ($ACTUAL_MANIFEST_SHA256 != $APPROVED_MANIFEST_SHA256) — ABORT"; exit 1; }
REMOTE_REFS="$(git ls-remote "$APPROVED_TEAM_REPO_URL")" || { echo "git ls-remote failed — ABORT"; exit 1; }
if [ -n "$REMOTE_REFS" ]; then
  echo "TEAM_REPO_URL already has refs (not empty); use Path B (HISTORY-PURGE.md) or a new repo — ABORT"; exit 1
fi

cd "$STAGING"
verify_manifest "$REVIEW_MANIFEST"
DEFAULT_BRANCH="${DEFAULT_BRANCH:-main}"
git init -b "$DEFAULT_BRANCH"
git add -A  # gbrain-allow-shared-tree-git: first commit of a fresh single-writer export repo verified directly against the SHA-256-pinned manifest
unread=$(git -c core.quotePath=false diff --cached --name-only | LC_ALL=C sort | LC_ALL=C comm -23 - "$EXPORT_LIST")
[ -z "$unread" ] || { printf 'not on reviewed export list — ABORT:\n%s\n' "$unread"; exit 1; }
git commit -m "Initial import — sanitized team brain"
# Verify the ACTUAL committed HEAD tree paths, modes, and Git blob bytes against the approved manifest
# (catches pre-commit hooks, smudge/clean filters, symlinks, or any unreviewed staged file)
python3 - "$REVIEW_MANIFEST" <<'PY'
import hashlib, subprocess, sys
manifest = {}
for line in open(sys.argv[1], encoding="utf-8"):
    line = line.rstrip("\r\n")
    if not line: continue
    if len(line) < 67 or line[64:66] not in ("  ", " *") or any(c not in "0123456789abcdefABCDEF" for c in line[:64]):
        sys.stderr.write(f"malformed manifest line: {line!r} — ABORT\n")
        sys.exit(1)
    h, p = line[:64].lower(), line[66:]
    manifest[p] = h
raw_tree = subprocess.check_output(["git", "-c", "core.quotePath=false", "ls-tree", "-r", "-z", "HEAD"])
committed = {}
for rec in raw_tree.split(b"\0"):
    if not rec: continue
    meta, path_b = rec.split(b"\t", 1)
    mode, obj_type, oid = meta.decode("ascii").split(" ")
    p = path_b.decode("utf-8")
    if mode not in ("100644", "100755") or obj_type != "blob":
        sys.stderr.write(f"non-regular git object in HEAD tree ({mode} {obj_type} {p}) — ABORT\n")
        sys.exit(1)
    committed[p] = oid
if sorted(committed) != sorted(manifest):
    extra = sorted(set(committed) - set(manifest))
    missing = sorted(set(manifest) - set(committed))
    sys.stderr.write(f"committed HEAD tree does not match approved manifest (extra={extra}, missing={missing}) — ABORT\n")
    sys.exit(1)
for p, expected in manifest.items():
    blob = subprocess.check_output(["git", "cat-file", "blob", committed[p]])
    if hashlib.sha256(blob).hexdigest() != expected:
        sys.stderr.write(f"committed blob hash mismatch for {p} — ABORT\n")
        sys.exit(1)
PY
git remote add origin "$APPROVED_TEAM_REPO_URL"
# Verify effective Git push destination(s) after url.*.pushInsteadOf / insteadOf rewrites
PUSH_URLS="$(git remote get-url --push --all origin)"
PUSH_URL_COUNT="$(printf '%s\n' "$PUSH_URLS" | sed '/^$/d' | wc -l | tr -d ' ')"
[ "$PUSH_URL_COUNT" = "1" ] || { echo "expected exactly 1 effective push URL, got $PUSH_URL_COUNT — ABORT"; exit 1; }
EFFECTIVE_PUSH_URL="$(printf '%s\n' "$PUSH_URLS" | sed -n '1p')"
[ "$EFFECTIVE_PUSH_URL" = "$APPROVED_TEAM_REPO_URL" ] || { echo "effective push URL ($EFFECTIVE_PUSH_URL) differs from APPROVED_TEAM_REPO_URL ($APPROVED_TEAM_REPO_URL) — ABORT"; exit 1; }
if [ -n "$PERSONAL_ORIGIN" ] && [ "$(norm_url "$EFFECTIVE_PUSH_URL")" = "$(norm_url "$PERSONAL_ORIGIN")" ]; then
  echo "effective push URL matches personal brain origin — ABORT"; exit 1
fi
EFFECTIVE_REFS="$(git ls-remote "$EFFECTIVE_PUSH_URL")" || { echo "git ls-remote on effective push URL failed — ABORT"; exit 1; }
if [ -n "$EFFECTIVE_REFS" ]; then
  echo "effective push destination is not empty — ABORT"; exit 1
fi
gbrain git commit-push --push-only --path "$STAGING" --branch "$DEFAULT_BRANCH"
```

#### Path B — Existing Shared Repo with Sensitive History (`remediate-existing`)

Read and follow [HISTORY-PURGE.md](HISTORY-PURGE.md) in full before Step 1.

#### Rebuild Serving Index & Stamp the TEAM Brain Shared (Never the Personal Brain)

- **For `new-export`:** initialize a dedicated team profile, bind its source to
  a fresh clone `$TEAM_CLONE_DIR` (`gbrain sources add team --path "$TEAM_CLONE_DIR"`
  plus `sync.repo_path`), import/sync, and verify a known exported slug via
  `gbrain get <exported-slug>`.
- **For `remediate-existing`:** keep the team endpoint out of service until
  `TEAM_BRAIN_HOME`'s registered source (`gbrain sources list --json`) points at
  a **fresh clone** of the purged `$SHARED_REPO_URL`, its database/facts index
  is **rebuilt from scratch** from that clean tree, and Phase 4 positive
  control + negative leak queries pass against that exact serving profile:

```bash
set -euo pipefail
: "${BRAINIFY_RUN_ENV:?set BRAINIFY_RUN_ENV from Run Setup}"
source "$BRAINIFY_RUN_ENV"
: "${TEAM_BRAIN_HOME:?export TEAM_BRAIN_HOME to the team brain GBrain home}"
: "${EXPECTED_TEAM_SLUG:?set EXPECTED_TEAM_SLUG to a known exported page slug}"
TEAM_REPO="$(realpath "$(GBRAIN_HOME="$TEAM_BRAIN_HOME" gbrain config get sync.repo_path)")"
[ "$TEAM_REPO" != "$PERSONAL_REAL" ] || { echo "refusing to stamp personal brain shared — ABORT"; exit 1; }
TEAM_SOURCE_ID="$(GBRAIN_HOME="$TEAM_BRAIN_HOME" gbrain sources list --json | python3 -c 'import json,os,sys; target=os.path.realpath(sys.argv[1]); data=json.load(sys.stdin); rows=data if isinstance(data,list) else data.get("sources",[]); hits=[str(r.get("id") or r.get("source_id") or "") for r in rows if isinstance(r,dict) and r.get("local_path") and os.path.realpath(r["local_path"])==target]; print(hits[0] if len(hits)==1 else "")' "$TEAM_REPO")"
[ -n "$TEAM_SOURCE_ID" ] || { echo "team profile has no unique source bound to $TEAM_REPO — run gbrain sources add team --path $TEAM_REPO first"; exit 1; }
GBRAIN_HOME="$TEAM_BRAIN_HOME" gbrain get "$EXPECTED_TEAM_SLUG" --source-id "$TEAM_SOURCE_ID" >/dev/null
GBRAIN_HOME="$TEAM_BRAIN_HOME" gbrain config set brain.audience shared
```

*Note:* `brain.audience` is stored in the local GBrain profile config; each
teammate mounting the shared repo should likewise run
`GBRAIN_HOME=<team-home> gbrain config set brain.audience shared` on setup.

---

### Phase 6: Optional Recurring Read-Only Audit

Schedule a weekly `MODE=report-only` run via `cron-scheduler` (if installed)
or your OS scheduler against `TEAM_BRAIN_HOME`. Automated runs never edit or
push; they report findings to the owner.

## Contract

- **Inputs:** an explicit mode (`report-only`, `new-export`, or `remediate-existing`), `COMPANY_SLUG` (for `new-export`) or dedicated `TEAM_BRAIN_HOME` (never the personal brain), and `CLEAN_CONTROL_QUERY` for Phase 4 retrieval verification.
- **Guarantees:** stages only files on `$EXPORT_LIST` inside a `0700` directory, requires full per-file review + SHA-256 manifest lock before publishing, verifies clean via regex + personal-PII sweeps + isolated PGLite retrieval with a positive control, refuses unleased force pushes or non-empty `new-export` remotes, and never mutates the personal brain.

## Anti-Patterns

- Using `gbrain forget` for sanitization (it leaves underlying Markdown intact).
- Copying whole folders into staging without an explicit reviewed `$EXPORT_LIST`.
- Stamping `brain.audience shared` on the personal brain profile instead of the dedicated `TEAM_BRAIN_HOME`.
- Running an unleased force push or bypassing a failed remote-ref lease or positive-control query.
- Marking a `report-only` triage run `CLEAN` without Phase 3 full-file review.

## When it fails

Follow the [agent operator protocol](../conventions/agent-operator-protocol.md) for any gbrain error `code`, exit code, `[AGENT]` block, or notice block. Specific to this skill:

- **`write_pending` (exit `10`):** poll `gbrain write-request <request_id>`;
  never retry sanitization via `gbrain forget` or replay duplicate commits.
- **`git_push_unavailable` / remote moved:** stop and report; never override
  a failed lease or non-empty remote check.

## Output Format

```text
COMPANY-BRAINIFY [<mode>]: <CLEAN | TRIAGE-ONLY | FINDINGS | ABORTED>
- Files reviewed (SHA-256 locked): <N or "0 (report-only triage)">
- Non-Markdown files flagged: <M>
- Retrieval verification: <hybrid | keyword-only> (positive control: <N> rows; leak checks: <K>/4 clean)
- Target repo / branch: <url or local-only>
```
