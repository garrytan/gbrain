#!/bin/bash
#
# check-privacy.sh — CLAUDE.md:550 enforcement.
#
# CLAUDE.md forbids the private OpenClaw fork name in public artifacts:
# CHANGELOG.md, README.md, docs/, skills/, PR titles + bodies, commit
# messages, and comments in checked-in code. This script greps for the
# banned name in either the staged index (for pre-commit hooks) or the
# working tree (for CI) and fails loudly if found.
#
# The allow-list below whitelists files where the name is legitimate
# — specifically, this script itself (where we reference the name to
# describe the rule) and upgrade guides that historically referenced
# the pre-rename fork name.
#
# Usage:
#   scripts/check-privacy.sh          # scan working tree
#   scripts/check-privacy.sh --staged # scan git staged index
#   scripts/check-privacy.sh --help
#
# Exit codes:
#   0  clean
#   1  banned name found (or --help printed)
#   2  git / grep not available

set -euo pipefail

. "$(dirname "$0")/lib/guard-candidates.sh"

BANNED_NAME='wintermute'
# v0.25.1 (codex T7): additional patterns from wintermute-specific filesystem
# layouts that would leak private fork context if they slipped through a port.
# `wintermute_only` already matches via the case-insensitive `wintermute` regex
# above; this list is for orthogonal patterns.
BANNED_PATHS=(
  '/data/brain/'
  '/data/.openclaw/'
)

usage() {
  cat <<EOF
scripts/check-privacy.sh — scan for the banned OpenClaw fork name.

USAGE:
  scripts/check-privacy.sh           Scan all tracked files in the working tree.
  scripts/check-privacy.sh --staged  Scan only files staged for commit.
  scripts/check-privacy.sh --help    Show this message.

The script greps for '${BANNED_NAME}' (case-insensitive) in:
  - CHANGELOG.md, README.md
  - docs/**
  - skills/**
  - src/**
  - test/**
  - scripts/**

Allow-list (references to the name are permitted):
  - scripts/check-privacy.sh itself
  - docs/UPGRADING_DOWNSTREAM_AGENTS.md (historical context for pre-rename upgrades)
  - .git/** (branch names, commit history — not checked in artifacts)

Exit codes: 0 clean, 1 banned name found, 2 setup error.
EOF
}

MODE=working
for arg in "$@"; do
  case "$arg" in
    --staged) MODE=staged ;;
    --help|-h) usage; exit 1 ;;
    *)
      echo "Unknown argument: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v git >/dev/null 2>&1; then
  echo "check-privacy: git not found" >&2
  exit 2
fi

# Build the file list by scanning-mode.
if [ "$MODE" = staged ]; then
  FILES=$(git diff --cached --name-only --diff-filter=ACMR) || FILES_UNREAD=1
else
  FILES=$(git ls-files) || FILES_UNREAD=1
fi
if [ -n "${FILES_UNREAD:-}" ]; then
  echo "check-privacy: git could not list the files, so nothing was scanned" >&2
  exit 2
fi

if [ -z "$FILES" ]; then
  exit 0
fi

ALL_FILES="$FILES"

SCAN_PATTERNS=(-iF -e "$BANNED_NAME")
for path in "${BANNED_PATHS[@]}"; do
  SCAN_PATTERNS+=(-e "$path")
done
FILES="$(guard_candidates "${SCAN_PATTERNS[@]}" <<< "$ALL_FILES")"

# Allow-list: files in which the banned name is legitimate.
# Meta-rule docs (define the rule itself), auto-generated LLM indexes,
# and historical upgrade guides reference the banned name by necessity.
ALLOW_LIST=(
  'scripts/check-privacy.sh'
  # v0.41.16.0: sibling rule-enforcement script for test/fixtures/
  # conversation-formats/. Same meta-exception as check-privacy.sh
  # itself — the script's BANNED_TOKENS array literally names the
  # tokens it forbids.
  'scripts/check-fixture-privacy.sh'
  'CLAUDE.md'
  'docs/UPGRADING_DOWNSTREAM_AGENTS.md'
  # v0.25.1 (codex T7) BANNED_PATHS allow-list:
  # Historical docs, frozen migration files, test fixtures, and env-var
  # fallbacks where /data/brain/ or /data/.openclaw/ appears legitimately.
  # New skills/, src/, and tests must NOT slip onto this list — extend the
  # banned check above instead.
  'docs/GBRAIN_RECOMMENDED_SCHEMA.md'
  'docs/GBRAIN_V0.md'
  'docs/guides/minions-shell-jobs.md'
  'scripts/smoke-test.sh'
  'skills/migrations/v0.9.0.md'
  'skills/migrations/v0.14.0.md'
  'test/storage-status.test.ts'
  # CHANGELOG.md: the v0.25.1 entry documents the BANNED_PATHS literals in
  # describing what the guard forbids, so it is exempt from the PATH check
  # only. The fork-name check still runs on it (see the loop below): the
  # notes are the most-read public artifact and the name has leaked there.
  'CHANGELOG.md'
  # skills/migrations/v0.25.1.md is the agent-readable upgrade
  # walkthrough; it explains the privacy-guard extension to the
  # operating agent and references the banned literals while doing so.
  'skills/migrations/v0.25.1.md'
  # v0.29.1: the recency-decay default-map test asserts that
  # DEFAULT_RECENCY_DECAY's keys do NOT include fork-specific path
  # prefixes. The test must name the banned tokens to assert their
  # absence — same exception status as scripts/check-privacy.sh,
  # CHANGELOG.md, and CLAUDE.md (meta-rule enforcement requires
  # mentioning what the rule forbids).
  'test/recency-decay.test.ts'
  # v0.32.5: the sibling check-test-real-names.sh enforces the same
  # privacy rule for test fixtures and lists the banned names literally
  # (Wintermute, Hermes, etc) inside its BANNED_NAMES + ALLOWLIST arrays.
  # Same meta-rule-enforcement exception as scripts/check-privacy.sh itself.
  'scripts/check-test-real-names.sh'
  # v0.34 / Lane CI: scripts/check-proposal-pii.sh and its test list the
  # banned literal as part of the structural denylist they enforce against
  # docs/proposals/*.md. Same meta-rule-enforcement exception as the two
  # entries above — describing what the rule forbids requires naming it.
  'scripts/check-proposal-pii.sh'
  'test/scripts/check-proposal-pii.test.ts'
  # v0.32.3.0: the functional-area-resolver skill's behavior-contract
  # section describes the privacy guarantees the skill preserves and
  # references the banned literals while doing so (line 306). Same
  # meta-rule-enforcement exception as scripts/check-privacy.sh and
  # CHANGELOG.md — describing what the rule forbids requires naming it.
  'skills/functional-area-resolver/SKILL.md'
  # v0.36.0.0: the gbrain skillpack harvest privacy linter's whole job
  # is to catch the banned literal leaking into gbrain. The regex
  # pattern in harvest-lint.ts is `\bWintermute\b` by necessity; the
  # tests verify that pattern fires by feeding it the banned string;
  # the harvest skill markdown describes the substitution policy
  # ("Wintermute → your OpenClaw") as part of the genericization
  # checklist. Same meta-rule-enforcement exception as the privacy
  # checks themselves.
  'src/core/skillpack/harvest-lint.ts'
  'test/skillpack-harvest-lint.test.ts'
  'test/skillpack-harvest.test.ts'
  'test/skillpack-flow.test.ts'
  'skills/skillpack-harvest/SKILL.md'
  # v0.40.1.0 Track D / T5: the qrels gate test contains a privacy-grep
  # regression guard whose block list names the banned literal to assert
  # it's NOT in the qrels fixture. Same meta-rule-enforcement exception
  # as the other test entries above.
  'test/eval-replay-gate.test.ts'
)

is_allowed() {
  local f="$1"
  for a in "${ALLOW_LIST[@]}"; do
    if [ "$f" = "$a" ]; then
      return 0
    fi
  done
  return 1
}

FOUND=0
while IFS= read -r file; do
  [ -z "$file" ] && continue
  [ ! -f "$file" ] && continue
  if is_allowed "$file"; then
    # CHANGELOG.md is allow-listed for the BANNED_PATHS literals only; the
    # fork-name check applies to it like any other public artifact.
    if [ "$file" = "CHANGELOG.md" ] && grep -in "$BANNED_NAME" "$file" >/dev/null 2>&1; then
      echo "[check-privacy] BANNED NAME in $file:" >&2
      grep -in "$BANNED_NAME" "$file" | sed 's|^|  |' >&2
      FOUND=1
    fi
    continue
  fi
  # Case-insensitive grep; only specific extensions + known docs.
  case "$file" in
    *.md|*.ts|*.tsx|*.mjs|*.js|*.jsx|*.py|*.sh|*.json|*.yaml|*.yml|*.txt|*.rs|*.toml|*.html|*.tsv|*.jsonl|*.ndjson|*.template|*.sql|*.swift|*.cfg|README*|CHANGELOG*|CLAUDE*|AGENTS*)
      if grep -in "$BANNED_NAME" "$file" >/dev/null 2>&1; then
        echo "[check-privacy] BANNED NAME in $file:" >&2
        grep -in "$BANNED_NAME" "$file" | sed 's|^|  |' >&2
        FOUND=1
      fi
      # Banned wintermute-specific filesystem paths (codex T7).
      for path in "${BANNED_PATHS[@]}"; do
        if grep -nF "$path" "$file" >/dev/null 2>&1; then
          echo "[check-privacy] BANNED PATH '$path' in $file:" >&2
          grep -nF "$path" "$file" | sed 's|^|  |' >&2
          FOUND=1
        fi
      done
      ;;
  esac
done <<< "$FILES"

# Regression guard (GST-6391): block hardcoded non-synthetic US/NANP phone
# numbers in tracked test/ and recipes/ files (all non-binary files, including
# .jsonl/.ndjson fixtures). Synthetic NANP placeholders (NPA-555-0100 through
# NPA-555-0199, or non-assignable area code 555) and known-bad guard self-test
# fixtures under test/fixtures/guards/*/bad* are exempt. In --staged mode,
# reads staged git index blobs rather than working-tree copies.
PHONE_FOUND=0
PHONE_SCOPE=$(awk '
  /^test\/fixtures\/guards\/[^\/]+\/bad(-[^\/]+)?\// { next }
  tolower($0) ~ /\.(png|jpe?g|gif|webp|avif|pdf|tar|gz|tgz|zip|wasm|bin|sqlite|db|mp3|wav|m4a|ogg|ico|woff2?|ttf|otf)$/ { next }
  /^(test|recipes)\// { print }
' <<< "$ALL_FILES")

if [ -n "$PHONE_SCOPE" ]; then
  PHONE_AWK='
    BEGIN {
      p_e164 = "[+]1[ .-]?[(]?[2-9][0-9][0-9][)]?[ .-]?[2-9][0-9][0-9][ .-]?[0-9][0-9][0-9][0-9]"
      p_pref = "[+]1[2-9][0-9][0-9][2-9][0-9][0-9][0-9]?[0-9]?[0-9]?"
      p_fmt  = "(1[ .-])?([(][2-9][0-9][0-9][)][ .-]?[2-9][0-9][0-9][ .-][0-9][0-9][0-9][0-9]|[2-9][0-9][0-9][.-][2-9][0-9][0-9][.-][0-9][0-9][0-9][0-9])"
      p_c11  = "1[2-9][0-9][0-9][2-9][0-9][0-9][0-9][0-9][0-9][0-9]"
      pat = "(" p_e164 "|" p_pref "|" p_fmt "|" p_c11 ")"
    }
    function is_nonword(ch) { return ch == "" || ch !~ /[A-Za-z0-9_]/ }
    function is_violation(tok,    digits, area, exch, line4) {
      digits = tok
      gsub(/[^0-9]/, "", digits)
      if (substr(tok, 1, 2) == "+1" && length(digits) >= 7 && length(digits) <= 10) {
        area = substr(digits, 2, 3)
        exch = substr(digits, 5, 3)
        if (area == "555") return 0
        if (exch == "555" && (length(digits) == 7 || substr(digits, 8) ~ /^0(1[0-9]?)?$/)) return 0
        return 1
      }
      if (length(digits) == 11 && substr(digits, 1, 1) == "1") {
        area = substr(digits, 2, 3)
        exch = substr(digits, 5, 3)
        line4 = substr(digits, 8, 4)
      } else if (length(digits) == 10) {
        area = substr(digits, 1, 3)
        exch = substr(digits, 4, 3)
        line4 = substr(digits, 7, 4)
      } else {
        return 0
      }
      if (area == "555") return 0
      if (exch == "555" && line4 ~ /^01[0-9][0-9]$/) return 0
      return 1
    }
    {
      rest = $0
      prev = ""
      while (match(rest, pat)) {
        before = (RSTART > 1) ? substr(rest, RSTART - 1, 1) : prev
        after = substr(rest, RSTART + RLENGTH, 1)
        tok = substr(rest, RSTART, RLENGTH)
        if (is_nonword(before) && is_nonword(after)) {
          if (is_violation(tok)) {
            print NR
            next
          }
          prev = substr(rest, RSTART + RLENGTH - 1, 1)
          rest = substr(rest, RSTART + RLENGTH)
        } else {
          prev = substr(rest, RSTART, 1)
          rest = substr(rest, RSTART + 1)
        }
      }
    }
  '
  if [ "$MODE" = staged ]; then
    while IFS= read -r file; do
      [ -z "$file" ] && continue
      phone_lines=$(git show ":$file" | LC_ALL=C awk "$PHONE_AWK")
      if [ -n "$phone_lines" ]; then
        phone_lines_csv=$(printf '%s' "$phone_lines" | tr '\n' ',' | sed 's/,$//')
        echo "[check-privacy] HARDCODED US PHONE NUMBER in $file (line(s): $phone_lines_csv)" >&2
        PHONE_FOUND=1
      fi
    done <<< "$PHONE_SCOPE"
  else
    PHONE_CANDIDATE_ERE='(^|[^A-Za-z0-9_])(\+1[ .-]?\(?[2-9][0-9]{2}\)?[ .-]?[2-9][0-9]{2}[ .-]?[0-9]{4}|\+1[2-9][0-9]{2}[2-9][0-9]{2}[0-9]{0,3}|(1[ .-])?(\([2-9][0-9]{2}\)[ .-]?[2-9][0-9]{2}[ .-][0-9]{4}|[2-9][0-9]{2}[.-][2-9][0-9]{2}[.-][0-9]{4})|1[2-9][0-9]{2}[2-9][0-9]{2}[0-9]{4})([^A-Za-z0-9_]|$)'
    PHONE_CANDIDATES="$(guard_candidates -IE -e "$PHONE_CANDIDATE_ERE" <<< "$PHONE_SCOPE")"
    while IFS= read -r file; do
      [ -z "$file" ] && continue
      [ ! -f "$file" ] && continue
      phone_lines=$(LC_ALL=C awk "$PHONE_AWK" "$file")
      if [ -n "$phone_lines" ]; then
        phone_lines_csv=$(printf '%s' "$phone_lines" | tr '\n' ',' | sed 's/,$//')
        echo "[check-privacy] HARDCODED US PHONE NUMBER in $file (line(s): $phone_lines_csv)" >&2
        PHONE_FOUND=1
      fi
    done <<< "$PHONE_CANDIDATES"
  fi
fi

if [ "$FOUND" -eq 1 ]; then
  echo "" >&2
  echo "The private OpenClaw fork name is banned in public artifacts." >&2
  echo "CLAUDE.md:550. Replace with 'your OpenClaw', 'OpenClaw reference deployment', or 'openclaw-reference'." >&2
fi

if [ "$PHONE_FOUND" -eq 1 ]; then
  echo "" >&2
  echo "Hardcoded non-synthetic US phone numbers are banned in test/ and recipes/." >&2
  echo "Replace with a NANP synthetic placeholder (555-0100 through 555-0199, or area code 555)." >&2
fi

if [ "$FOUND" -eq 1 ] || [ "$PHONE_FOUND" -eq 1 ]; then
  exit 1
fi

exit 0
