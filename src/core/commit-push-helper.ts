/** The committed `scripts/brain-commit-push.sh` that `gbrain sources harden` writes, and the protocol line it shares with the hook. */
import { GIT_PATHSPEC_ENV_VARS } from './git-env.ts';

export const HELPER_BANNER = '# gbrain brain-commit-push helper (v0.42.44+)';
export const HELPER_REL = 'scripts/brain-commit-push.sh';
export const DURABILITY_PROTOCOL = 2;
export const PROTOCOL_LINE = `# gbrain-protocol: ${DURABILITY_PROTOCOL}`;

export function renderCommitPushHelper(): string {
  return `#!/usr/bin/env bash
${HELPER_BANNER}
${PROTOCOL_LINE}
# THE DURABILITY GUARANTEE: commit the named paths and push, safely, in a
# checkout other agents share. Refuses to exit 0 without a confirmed push.
#   scripts/brain-commit-push.sh "message" <path> [path ...]
#   scripts/brain-commit-push.sh --push-only
#   scripts/brain-commit-push.sh --pull
# Delegates to a gbrain whose \`git commit-push\` scans every push (lock, path-scoped commit, in-memory
# merge, fast-forward-only checkout). Without a capable gbrain it only commits
# the paths under the lock and pushes nothing (only gbrain scans the unpublished
# commits for secrets first), exiting 4. It never runs pull --rebase, stash or reset. Guide: docs/guides/shared-checkout-git.md
set -euo pipefail
unset $(git rev-parse --local-env-vars) 2>/dev/null || true
unset ${GIT_PATHSPEC_ENV_VARS.join(' ')}

_managed_git="$(git rev-parse --git-dir 2>/dev/null || echo .git)"
if [ -e "$_managed_git/gbrain-managed.json" ] || [ -e .gbrain-managed ]; then
  {
    echo "Error [writer_coordinator_required]: this checkout is a managed canonical worktree; its persistence owner is the only Git writer of pages, so this helper committed nothing."
    echo "Why: a page file committed around the owner, or left uncommitted, is out of step with the database."
    echo "Fix: save pages through gbrain (put_page, edit_page, remember or capture; gbrain put <slug> with the page on stdin). Commit files that are not pages with gbrain git commit-push -m '<msg>' -- <paths>."
    echo "Next: ask_user"
    echo "Docs: docs/guides/shared-checkout-git.md#outcomes"
  } >&2
  exit 1
fi

_gbrain_cli() {
  local c
  for c in "$(command -v gbrain 2>/dev/null || true)" "$(git config --local --get gbrain.cliPath 2>/dev/null || true)"; do
    [ -n "$c" ] && [ -x "$c" ] && "$c" git commit-push --help 2>&1 | grep -q -e '--scan-timeout' && { printf '%s' "$c"; return 0; }
  done
  return 1
}

_branch="$(git symbolic-ref --quiet --short HEAD)" || { echo "detached HEAD: check out a branch first" >&2; exit 1; }
_run() {
  local rc=0
  "$_cli" git commit-push "$@" || rc=$?
  if [ "$rc" -eq 4 ]; then
    echo "PUSH FAILED — commit is local-only, NEEDS ATTENTION (see \${GBRAIN_HOME:-$HOME}/.gbrain/brain-push.log)" >&2
  fi
  exit "$rc"
}
if _cli="$(_gbrain_cli)"; then
  case "\${1:-}" in
    --push-only) if [ -n "\${2:-}" ]; then _run --push-only --scan-secrets --branch "$2"; else _run --push-only --scan-secrets; fi ;;
    --pull) _run --pull ;;
  esac
  _msg="\${1:?usage: brain-commit-push.sh <message> <path> [paths...]}"; shift
  [ "$#" -gt 0 ] || { echo "refusing a repo-wide commit: pass explicit path(s)" >&2; exit 2; }
  _run -m "$_msg" -- "$@"
fi

# ── Fallback: no gbrain that knows \`git commit-push\` on this machine ──────────
_branch="$(git symbolic-ref --quiet --short HEAD)" || { echo "detached HEAD: check out a branch first" >&2; exit 1; }
# Named paths whose bytes HEAD lacks after the commit: git add stages nothing, exit 0, for an edit flagged
# assume-unchanged or skip-worktree and for a file inside a nested repository (NUL-separated, so no path is quoted).
_unindexed() {
  local p
  for p in "$@"; do
    if [ -e "$p" ] && [ ! -d "$p" ] && ! git ls-files --error-unmatch -- "$p" >/dev/null 2>&1; then printf '%s\\n' "$p"; fi
  done
  return 0
}
_unstaged() {
  local e p d disk
  while IFS= read -r -d '' e; do
    case "$e" in
      [a-zS]\\ *) p="\${e#??}"
        if [ -L "$p" ]; then disk="$(printf '%s' "$(readlink -- "$p")" | git hash-object --stdin)"
        elif [ -e "$p" ]; then disk="$(git hash-object -- "$p")"
        else case "$e" in [sS]*) continue ;; esac; disk=""; fi
        [ "$disk" = "$(git rev-parse -q --verify "HEAD:./$p" || true)" ] || printf '%s\\n' "$p" ;;
    esac
  done < <(git ls-files -v -z -- "$@")
  while IFS= read -r -d '' e; do
    case "$e" in ?\\ *) ;; *) printf '%s\\n' "\${e#???}" ;; esac
  done < <(git status --porcelain -z --untracked-files=all --no-renames -- "$@")
  _unindexed "$@"
  for p in "$@"; do
    [ -d "$p" ] || continue
    d="$(dirname -- "$p")"
    while [ "$d" != "." ] && [ "$d" != "/" ]; do
      if [ -e "$d/.git" ]; then printf '%s\\n' "$p"; break; fi
      d="$(dirname -- "$d")"
    done
  done
  return 0
}
_skipped=""
_report_skipped() {
  [ -n "$_skipped" ] || return 0
  {
    echo "Error [commit_paths_skipped]: git did not commit these named path(s); the other named paths were $1:"
    printf '%s\\n' "$_skipped" | sed 's/^/  /'
    echo "Why: git add stages nothing and still exits 0 for a modified file flagged assume-unchanged or skip-worktree, or a file inside a nested Git repository."
    echo "Fix: read the flags with git ls-files -v -- <path> and ask the user (a skip-worktree flag is often set on purpose to keep local edits out of commits); to commit the edits clear them (git update-index --no-assume-unchanged -- <path>, and separately git update-index --no-skip-worktree -- <path>), or move the file out of the nested repository, then rerun."
    echo "Next: ask_user"
  } >&2
}
_finish() {
  [ -z "$_skipped" ] && exit 0
  _report_skipped "committed, and already on the remote"
  exit 1
}
echo "[brain-commit-push] gbrain git commit-push unavailable; using the minimal locked commit, which pushes nothing" >&2
_log="\${GBRAIN_HOME:-$HOME}/.gbrain/brain-push.log"
mkdir -p "$(dirname "$_log")" 2>/dev/null || true
# The absolute lock path, as gbrain spells it: the marker below must name this exact lock.
_gp="$(git rev-parse --git-path brain-commit.lock)"
_gd="$(cd "$(dirname "$_gp")" && pwd -P)"
_lock="$_gd/brain-commit.lock"
if command -v flock >/dev/null 2>&1; then
  exec 8>"$_lock"
  flock -w "\${GBRAIN_COMMIT_LOCK_WAIT_SECONDS:-\${GBRAIN_PUSH_LOCK_WAIT_SECONDS:-60}}" 8 || { echo "commit_lock_busy: another writer holds the commit lock" >&2; exit 1; }
  exec 9>"$_gd/gbrain-push.lock"
  flock -w "\${GBRAIN_COMMIT_LOCK_WAIT_SECONDS:-\${GBRAIN_PUSH_LOCK_WAIT_SECONDS:-60}}" 9 || { echo "commit_lock_busy: another writer holds the push lock" >&2; exit 1; }
  export BRAIN_COMMIT_LOCK_HELD="$_lock" GBRAIN_COMMIT_VIA="$_lock"
else
  echo "[brain-commit-push] flock not found: committing without the writer lock (install gbrain or flock)" >&2
fi
case "\${1:-}" in
  --pull)
    git fetch --no-tags origin "$_branch"
    # In a sparse checkout git overwrites a local file without checking, so look first.
    if [ "$(git config --type=bool --get core.sparseCheckout 2>/dev/null)" = true ]; then
      cd "$(git rev-parse --show-toplevel)"
      _mine="$(git diff --name-only --diff-filter=A -z --no-renames HEAD "origin/$_branch" | while IFS= read -r -d '' _p; do
        _at="$_p"; _d="$(dirname -- "$_p")"
        while [ "$_d" != "." ]; do { [ -L "$_d" ] || { [ -e "$_d" ] && [ ! -d "$_d" ]; }; } && _at="$_d"; _d="$(dirname -- "$_d")"; done
        { [ -e "$_at" ] || [ -L "$_at" ]; } || continue
        if [ -d "$_at" ] && [ ! -L "$_at" ]; then
          [ -n "$(git ls-files --others -- ":(literal)$_at" | head -n 1)" ] || continue
        else
          git ls-files --error-unmatch -- ":(literal)$_at" >/dev/null 2>&1 && continue
        fi
        [ -f "$_p" ] && [ ! -L "$_p" ] && [ "$(git hash-object --no-filters -- "$_p")" = "$(git rev-parse "origin/$_branch:$_p")" ] && continue
        printf '  %s\\n' "$_at"
      done)"
      if [ -n "$_mine" ]; then
        printf 'NOT UPDATED: the incoming commits hold a file where this machine has its own; nothing was changed. Move or rename it, then run this again:\\n%s\\n' "$_mine" >&2
        exit 1
      fi
    fi
    # Where a file or link takes the place of a folder, git clears the folder, staged files included, so look first.
    _staged="$(git diff --cached --name-only --diff-filter=d -z --no-renames HEAD | while IFS= read -r -d '' _p; do
      [ "$(git cat-file -t "origin/$_branch:$_p" 2>/dev/null)" = tree ] && printf '  %s\\n' "$_p"
      _d="$(dirname -- "$_p")"
      while [ "$_d" != "." ]; do [ "$(git cat-file -t "origin/$_branch:$_d" 2>/dev/null)" = blob ] && printf '  %s\\n' "$_p"; _d="$(dirname -- "$_d")"; done
    done)"
    if [ -n "$_staged" ]; then
      printf 'NOT UPDATED: these staged files would be lost, because the incoming commits put something else in their place; nothing was changed. Commit them or move them with git mv, then run this again:\\n%s\\n' "$_staged" >&2
      exit 1
    fi
    git -c core.hooksPath=/dev/null merge --ff-only --no-overwrite-ignore --no-autostash "origin/$_branch" && exit 0
    echo "NOT UPDATED: git did not move this checkout, and no file here was changed. If git lists a file above, move or rename it (or commit your edit), then run this again." >&2
    exit 1 ;;
  --push-only) ;;
  *)
    _msg="\${1:?usage: brain-commit-push.sh <message> <path> [paths...]}"; shift
    [ "$#" -gt 0 ] || { echo "refusing a repo-wide commit: pass explicit path(s)" >&2; exit 2; }
    _specs=()
    for _p in "$@"; do
      [ -n "$_p" ] || { echo "refusing a repo-wide commit: empty path" >&2; exit 2; }
      _specs+=(":(literal)$_p")
    done
    git add -A -- "\${_specs[@]}"
    _commit=()
    _orphans="$(_unindexed "$@")"
    for _p in "$@"; do printf '%s\\n' "$_orphans" | grep -xF -- "$_p" >/dev/null || _commit+=(":(literal)$_p"); done
    if [ "\${#_commit[@]}" -eq 0 ] || git diff --cached --quiet -- "\${_commit[@]}"; then echo "nothing to commit"; else git commit --only -m "$_msg" -- "\${_commit[@]}"; fi
    _skipped="$(_unstaged "$@" | sort -u)" ;;
esac
_head="$(git rev-parse HEAD)"
exec 9>&- 8>&-
unset BRAIN_COMMIT_LOCK_HELD GBRAIN_COMMIT_VIA
# Never push without gbrain: its push scans every unpublished commit for secrets first, and this script cannot.
if [ "$(git ls-remote origin "refs/heads/$_branch" 2>/dev/null | cut -f1)" = "$_head" ]; then
  echo "$(date -u +%FT%TZ) [push] ok-already-on-remote $_branch $(git rev-parse --short "$_head")" >>"$_log"; _finish
fi
echo "$(date -u +%FT%TZ) [push] LOCAL-ONLY, NEEDS ATTENTION: $_branch @ $(git rev-parse --short "$_head") not pushed: gbrain is not installed, and only gbrain scans the commits before it pushes. Run: gbrain git commit-push --push-only" >>"$_log"
echo "NOT PUSHED — the commit is local-only. Install gbrain, then run: gbrain git commit-push --push-only (it scans the unpublished commits for secrets, then merges remote commits safely and pushes). Never git pull --rebase here." >&2
_report_skipped "committed locally, not pushed"
exit 4
`;
}
