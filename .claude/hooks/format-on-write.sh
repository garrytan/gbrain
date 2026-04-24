#!/usr/bin/env bash
# Claude Code PostToolUse hook — autofix what's safe on file write.
#
# Runs after Edit/Write/MultiEdit against the exact path that was touched.
# Must be fast (<300ms warm), idempotent, silent on success, and never
# block the tool call. If anything goes wrong, exit 0 — a formatter
# failure is not a good reason to stop the conversation.
#
# Principle: only deterministic, always-safe autofixes belong here.
# Linters and type-checkers report findings elsewhere (CI/PR comments).
#
# See docs/git.md and CLAUDE.md for the broader guardrail tier model.

set -uo pipefail

# Hook payload arrives as JSON on stdin. Extract the edited file path.
path="$(jq -r '.tool_input.file_path // empty' 2>/dev/null)"

[[ -z "$path" ]] && exit 0
[[ -f "$path" ]] || exit 0

case "$path" in
  *.ex|*.exs|*.heex)
    # mix format reads .formatter.exs from the project root. Warm `_build`
    # keeps this under ~200ms. Silence all output so the tool result stays
    # clean; the diff on next read will reflect any reformat.
    mix format "$path" >/dev/null 2>&1 || true
    ;;
esac

exit 0
