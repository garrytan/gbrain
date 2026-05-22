#!/usr/bin/env bash
# First-party secret scanner. Runs over the diff (PR) or full tree (push).
#
# Hard gate per docs/git.md — a hit here fails CI. Designed to only catch
# the obvious: provider-prefixed keys, AWS secrets, private-key headers.
# False positives are reducible by adding a path or literal to the allowlist.
#
# Works with just bash + git + grep — no external service.

set -uo pipefail

# Determine what we're scanning. On a PR, scan the diff against the base
# so pre-existing strings don't keep failing. On a push to main, scan the
# whole tree — anything new or old that's a secret should come out.
if [[ "${GITHUB_EVENT_NAME:-}" == "pull_request" ]]; then
  base="${GITHUB_BASE_REF:-main}"
  git fetch origin "$base" --depth=1 >/dev/null 2>&1 || true
  diff_args=("diff" "--unified=0" "origin/${base}...HEAD")
  mode="diff against origin/${base}"
else
  diff_args=("grep" "-n" "-I" "-E" "--color=never")
  mode="full tree grep"
fi

# Patterns to catch. Tuned for high precision — each needs a distinctive
# prefix or format so prose and plausibly-unrelated hex strings slip past.
patterns=(
  # AWS
  'AKIA[0-9A-Z]{16}'
  'ASIA[0-9A-Z]{16}'
  'aws_secret_access_key\s*=\s*["'"'"']?[A-Za-z0-9/+=]{40}'
  # GitHub
  'gh[pousr]_[A-Za-z0-9]{36,}'
  'github_pat_[A-Za-z0-9_]{80,}'
  # Google / GCP
  'AIza[0-9A-Za-z_\-]{35}'
  '"type":\s*"service_account"'
  # Slack
  'xox[baprs]-[0-9A-Za-z-]{10,}'
  # Stripe
  'sk_live_[0-9a-zA-Z]{24,}'
  'rk_live_[0-9a-zA-Z]{24,}'
  # OpenAI / Anthropic
  'sk-[A-Za-z0-9_\-]{32,}'
  'sk-ant-[A-Za-z0-9_\-]{90,}'
  # Private keys (header line)
  '-----BEGIN (RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----'
  # JWT-ish (three base64url segments separated by dots)
  'eyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}'
)

# Paths we explicitly trust — encrypted blobs, keys checked in for test
# fixtures, lockfiles, etc.
allowlist_paths=(
  'config/credentials/.*\.yml\.enc$'
  'config/credentials/test\.key$'
  'mix\.lock$'
  'package-lock\.json$'
  'bun\.lockb$'
  '\.github/scripts/secret-scan\.sh$'
  # Tests with deliberate pattern-shaped fixtures — secret-scan logic
  # tests need to feed `GBrain.Secrets.scan/1` real-looking patterns;
  # the inference proxy tests use fake `sk-ant-…` keys to exercise
  # the customer-key path without hitting a real provider.
  '^test/gbrain/secrets_test\.exs$'
  '^test/gbrain/secrets/logger_alarm_test\.exs$'
  '^test/gbrain_web/plugs/inference_proxy_test\.exs$'
)

# Paths that must NEVER appear in the repo, regardless of content.
# Defense in depth: a plaintext credentials file can slip past the
# content scan when the diff doesn't capture a pattern-matched secret
# in an added line (e.g. the secrets live in an untracked file that
# gets accidentally staged). Fail on the filename alone.
forbidden_paths=(
  'config/credentials/[^/]*\.yml$'
)

# Build single ERE filters.
allow_re="$(IFS='|'; echo "${allowlist_paths[*]}")"
forbidden_re="$(IFS='|'; echo "${forbidden_paths[*]}")"

check_forbidden() {
  local file="$1"
  if [[ -n "$forbidden_re" && "$file" =~ $forbidden_re ]]; then
    echo "::error file=${file}::forbidden path — this file must not be committed (likely a plaintext credentials file)"
    return 1
  fi
  return 0
}

echo "Secret scan mode: $mode"

hits=0

if [[ "${GITHUB_EVENT_NAME:-}" == "pull_request" ]]; then
  # Collect the diff once; scan in memory.
  diff="$(git "${diff_args[@]}" 2>/dev/null || true)"
  if [[ -z "$diff" ]]; then
    echo "No diff to scan."
    exit 0
  fi

  current_file=""
  while IFS= read -r line; do
    if [[ "$line" == diff\ --git* ]]; then
      current_file="$(printf '%s' "$line" | sed -E 's|^diff --git a/([^ ]+) b/.*|\1|')"
      # Forbidden filename check fires once per file, up-front.
      check_forbidden "$current_file" || hits=$((hits + 1))
      continue
    fi
    # Only inspect added lines ("+" but not the "+++" file header).
    [[ "$line" == +++* ]] && continue
    [[ "$line" != +* ]] && continue

    # Skip allowlisted paths.
    [[ -n "$allow_re" && "$current_file" =~ $allow_re ]] && continue

    for pat in "${patterns[@]}"; do
      if [[ "$line" =~ $pat ]]; then
        echo "::error file=${current_file}::possible secret matches /$pat/"
        hits=$((hits + 1))
        break
      fi
    done
  done <<< "$diff"
else
  # Full-tree scan (push to main). Walk all tracked files.
  while IFS= read -r file; do
    [[ -z "$file" ]] && continue
    check_forbidden "$file" || { hits=$((hits + 1)); continue; }
    [[ -n "$allow_re" && "$file" =~ $allow_re ]] && continue
    [[ ! -f "$file" ]] && continue
    # Skip binaries.
    if ! grep -Iq . "$file" 2>/dev/null; then
      continue
    fi
    for pat in "${patterns[@]}"; do
      while IFS= read -r match; do
        [[ -z "$match" ]] && continue
        line_no="${match%%:*}"
        echo "::error file=${file},line=${line_no}::possible secret matches /$pat/"
        hits=$((hits + 1))
      done < <(grep -n -E -- "$pat" "$file" 2>/dev/null || true)
    done
  done < <(git ls-files)
fi

if (( hits > 0 )); then
  echo
  echo "Secret scan: $hits potential secret(s) detected."
  echo "If these are false positives, add the path to allowlist_paths in .github/scripts/secret-scan.sh."
  exit 1
fi

echo "Secret scan: clean."
exit 0
