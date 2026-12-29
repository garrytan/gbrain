#!/bin/sh
# gbrain frontmatter pre-commit hook (v0.22.4+)
# gbrain-scope: notes/
# Validates YAML frontmatter on staged .md / .mdx files. Bypass with
# 'git commit --no-verify'. Uninstall with 'gbrain frontmatter install-hook --uninstall'.

set -e

if ! command -v gbrain >/dev/null 2>&1; then
  echo "gbrain not on PATH; skipping frontmatter pre-commit (install gbrain to re-enable)." >&2
  exit 0
fi

# One path per line: -z disables git's quoting (a non-ASCII name would print
# as "caf\303\251.md"), tr turns the NUL terminators into newlines, and the
# read loop keeps spaces intact (a newline INSIDE a name is the one unsupported
# shape). The heredoc keeps the loop in this shell so 'failed' survives it.
staged=$(git diff --cached --name-only -z --diff-filter=ACM -- 'notes/' | tr '\0' '\n' | grep -E '\.mdx?$' || true)
[ -z "$staged" ] && exit 0

failed=0
while IFS= read -r f; do
  [ -f "$f" ] || continue
  if ! gbrain frontmatter validate "$f" >/dev/null 2>&1; then
    gbrain frontmatter validate "$f" >&2
    failed=1
  fi
done <<EOF
$staged
EOF

if [ $failed -ne 0 ]; then
  echo "" >&2
  echo "Frontmatter validation failed. Run 'gbrain frontmatter validate <file> --fix' to repair, or 'git commit --no-verify' to bypass." >&2
  exit 1
fi
