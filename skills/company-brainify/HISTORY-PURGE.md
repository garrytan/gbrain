# company-brainify: purge an existing shared repo's history

Phase 5 Path B of [company-brainify](SKILL.md) for ONE case only: an existing
shared team repository that already contains sensitive history. Read this whole
file before Step 1. All run variables carry over via
`${GBRAIN_HOME:-$HOME/.gbrain}/backups/brainify-current.env`.

**Prerequisites:** `gbrain`, `git` (2.30+ with `--atomic` and
`--force-with-lease`), `rsync`, `realpath`, `sha256sum` (or `shasum`), and
`git-filter-repo`.

## Step 1 — Preflight, Bind Reviewed Revision, Mirror Backup, and Preview Diff (ZERO Remote Writes)

No push happens in Step 1. Remote refs are pinned and verified against the
exact `$SOURCE_REV` commit you reviewed in Phases 1–4, and an untouched
mirror-clone backup is verified locally before Step 2.

```bash
set -euo pipefail
source "${GBRAIN_HOME:-$HOME/.gbrain}/backups/brainify-current.env"
for bin in gbrain git rsync realpath git-filter-repo; do
  command -v "$bin" >/dev/null || { echo "missing required tool: $bin — ABORT"; exit 1; }
done

: "${SHARED_REPO_URL:?set SHARED_REPO_URL to the shared team repo remote}"
if [ -n "$PERSONAL_ORIGIN" ] && [ "$(norm_url "$SHARED_REPO_URL")" = "$(norm_url "$PERSONAL_ORIGIN")" ]; then
  echo "SHARED_REPO_URL matches personal brain origin ($PERSONAL_ORIGIN) — ABORT"; exit 1
fi
if [ -d "$SHARED_REPO_URL" ] && [ "$(realpath "$SHARED_REPO_URL")" = "$PERSONAL_REAL" ]; then
  echo "SHARED_REPO_URL resolves to personal sync.repo_path ($PERSONAL_REAL) — ABORT"; exit 1
fi

# Verify reviewed staging tree still matches SHA-256 manifest
(cd "$STAGING" && verify_manifest "$REVIEW_MANIFEST")

WORK="$RUN_DIR/purge-work"
(umask 077; mkdir -p "$WORK")
rm -rf "$WORK/shared"

# 1. Pin live remote refs FIRST and verify mirror backup of untouched remote
git ls-remote "$SHARED_REPO_URL" > "$WORK/remote-refs.txt"
BACKUP_PATH="$RUN_DIR/shared-history-backup-$(date -u +%Y%m%d-%H%M%SZ)-$$.git"
git clone --mirror "$SHARED_REPO_URL" "$BACKUP_PATH"
chmod 700 "$BACKUP_PATH"
git -C "$BACKUP_PATH" log -1 >/dev/null || { echo "backup unreadable — ABORT"; exit 1; }

# 2. Clone working copy and verify it still matches BOTH pinned remote AND reviewed $SOURCE_REV
git clone "$SHARED_REPO_URL" "$WORK/shared"
cd "$WORK/shared"
git ls-remote origin | cmp -s - "$WORK/remote-refs.txt" \
  || { echo "remote moved during backup/clone — ABORT, re-run Step 1"; exit 1; }

DEFAULT_BRANCH="$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || git rev-parse --abbrev-ref HEAD)"
git checkout "$DEFAULT_BRANCH"
LEASE="$(awk -v b="refs/heads/$DEFAULT_BRANCH" '$2 == b {print $1}' "$WORK/remote-refs.txt")"
[ -n "$LEASE" ] || { echo "could not resolve remote SHA for $DEFAULT_BRANCH — ABORT"; exit 1; }
if [ -n "$SOURCE_REV" ] && [ "$LEASE" != "$SOURCE_REV" ]; then
  echo "remote $DEFAULT_BRANCH ($LEASE) moved ahead of reviewed revision ($SOURCE_REV) — ABORT and re-audit new commits first"
  exit 1
fi

# 3. Inventory ALL historical paths (not just current HEAD) outside $SCAN_DIRS plus any non-Markdown files
git -c core.quotePath=false log --all --name-only --pretty=format: | sort -u | grep -v '^$' > "$WORK/all-historical-paths.txt" || true
grep -vE '^(people|meetings|daily|companies|projects|analysis)/' "$WORK/all-historical-paths.txt" > "$WORK/outside-scan-dirs.txt" || true
grep -vE '\.md$' "$WORK/all-historical-paths.txt" > "$WORK/historical-non-md.txt" || true

# 4. Determine exact purge path list: ALL top-level directories AND root-level files in history
awk -F/ 'NF>1 {print $1 "/"} NF==1 && length($0)>0 {print $0}' "$WORK/all-historical-paths.txt" | sort -u > "$WORK/purge-paths.txt"

(umask 077; cat > "$WORK/purge.env.sh" <<EOF
SHARED_REPO_URL=$(printf '%q' "$SHARED_REPO_URL")
WORK=$(printf '%q' "$WORK")
BACKUP_PATH=$(printf '%q' "$BACKUP_PATH")
DEFAULT_BRANCH=$(printf '%q' "$DEFAULT_BRANCH")
LEASE=$(printf '%q' "$LEASE")
PURGE_PATHS_FILE=$(printf '%q' "$WORK/purge-paths.txt")
EOF
POINTER="${GBRAIN_HOME:-$HOME/.gbrain}/backups/brainify-current.env"
LINE=$(printf '[ -f %q ] && source %q' "$WORK/purge.env.sh" "$WORK/purge.env.sh")
grep -qxF "$LINE" "$POINTER" 2>/dev/null || printf '%s\n' "$LINE" >> "$POINTER"
)
echo "Step 1 complete (ZERO remote writes). Historical paths outside 6 standard dirs: $(wc -l < "$WORK/outside-scan-dirs.txt"); non-MD files: $(wc -l < "$WORK/historical-non-md.txt")."
```

## Step 2 — STOP. Present Confirmation Card and Wait for Typed "yes" or "do it"

Never rewrite or push without explicit typed confirmation ("yes" or "do it";
"ok"/"sure" are not consent). Show the user:

```text
DATA DELETION & REMOTE PUBLISH — Confirmation Required

What:  1) Rewrite git history locally across ALL historical top-level directories
          and root files listed in $PURGE_PATHS_FILE, re-adding ONLY the
          SHA-256-verified sanitized tree.
       2) Atomically force-push every branch and tag to $SHARED_REPO_URL under
          exact Step 1 leases (ZERO unleased pushes).
Target: $SHARED_REPO_URL (branch $DEFAULT_BRANCH, pinned at reviewed SHA $LEASE)
Guard:  Verified remote URL != personal brain origin ($PERSONAL_ORIGIN)
Backup: Untouched mirror clone verified readable at $BACKUP_PATH
Historical non-Markdown files removed/purged: [list from $WORK/historical-non-md.txt or "none"]
Historical paths outside 6 standard dirs: [list from $WORK/outside-scan-dirs.txt or "none"]
Refs pinned in $WORK/remote-refs.txt (each marked rewrite or delete):
  refs/heads/$DEFAULT_BRANCH  $LEASE  rewrite + re-add sanitized tree
  [every other branch/tag with explicit rewrite | delete decision]
Risk while this card waits: any teammate push to the shared remote moves the
      pinned refs and causes the atomic --force-with-lease push to fail closed
      (nothing pushed; re-run from Step 1). Host-retained refs (refs/pull/*,
      forks, caches) require Git host support GC.
Proceed? (yes/no)
```

## Step 3 — Local Rewrite, Pre-Push Verification, and Atomic Leased Push (Only After Typed "yes")

```bash
set -euo pipefail
source "${GBRAIN_HOME:-$HOME/.gbrain}/backups/brainify-current.env"
cd "$WORK/shared"

[ -z "$PERSONAL_ORIGIN" ] || [ "$(norm_url "$(git remote get-url origin)")" != "$(norm_url "$PERSONAL_ORIGIN")" ] \
  || { echo "origin matches personal brain — ABORT"; exit 1; }
git ls-remote origin | cmp -s - "$WORK/remote-refs.txt" \
  || { echo "remote moved since Step 1 — ABORT, nothing pushed, re-run from Step 1"; exit 1; }

git fetch --tags origin
for b in $(git for-each-ref --format='%(refname:lstrip=3)' refs/remotes/origin/); do
  if [ "$b" != "HEAD" ] && [ "$b" != "$DEFAULT_BRANCH" ]; then
    git branch -f "$b" "origin/$b"
  fi
done

: > "$WORK/delete-refs.txt"
# For any ref user explicitly approved deleting:
#   echo "refs/heads/<branch>" >> "$WORK/delete-refs.txt"; git branch -D "<branch>"
#   echo "refs/tags/<tag>" >> "$WORK/delete-refs.txt"; git tag -d "<tag>"

# Preserve clean reviewed staging files in $WORK/clean
CLEAN="$WORK/clean"
rm -rf "$CLEAN" && (umask 077; mkdir -p "$CLEAN")
rsync -a "$STAGING/" "$CLEAN/"
(cd "$CLEAN" && verify_manifest "$REVIEW_MANIFEST")

# Strip ALL history of every directory AND root-level file recorded in $PURGE_PATHS_FILE
[ -s "$PURGE_PATHS_FILE" ] || { echo "PURGE_PATHS_FILE empty — ABORT"; exit 1; }
rm -rf .git/filter-repo
git filter-repo --invert-paths --paths-from-file "$PURGE_PATHS_FILE" --force

# Recreate $DEFAULT_BRANCH safely as a clean single-commit orphan containing ONLY $CLEAN
if git show-ref --verify --quiet "refs/heads/$DEFAULT_BRANCH"; then
  git checkout "$DEFAULT_BRANCH"
else
  git checkout --orphan "$DEFAULT_BRANCH"
  git rm -rf --ignore-unmatch . >/dev/null 2>&1 || true
fi

# Re-add ONLY verified clean tree as ONE clean commit (delete any leftover files not in $CLEAN)
rsync -a --delete --exclude='.git' "$CLEAN/" "./"
git add -A  # gbrain-allow-shared-tree-git: single-writer history-rewrite clone verified against $EXPORT_LIST
tracked=$(git -c core.quotePath=false ls-files | LC_ALL=C sort)
expected=$(LC_ALL=C sort -u "$EXPORT_LIST")
[ "$tracked" = "$expected" ] || { echo "tracked files do not match reviewed EXPORT_LIST exactly — ABORT"; exit 1; }
git commit -m "Sanitize: re-add verified clean team brain"
git remote add origin "$SHARED_REPO_URL"

# PRE-PUSH VERIFICATION GATE (all checks must pass BEFORE touching remote!)
verify_manifest "$REVIEW_MANIFEST"
while IFS= read -r p; do
  [ -n "$p" ] || continue
  purged_commits="$(git rev-list --all -- "$p")"
  if [ -n "$purged_commits" ] && [ "$purged_commits" != "$(git rev-parse "$DEFAULT_BRANCH")" ]; then
    echo "old history of $p still exists locally — ABORT, nothing pushed"; exit 1
  fi
done < "$PURGE_PATHS_FILE"
git -C "$BACKUP_PATH" log -1 >/dev/null || { echo "backup unreadable — ABORT, nothing pushed"; exit 1; }

git ls-remote origin | cmp -s - "$WORK/remote-refs.txt" \
  || { echo "remote moved during rewrite — ABORT, nothing pushed, re-run from Step 1"; exit 1; }

LEASES=""; REFSPECS=""
while read -r old ref; do
  case "$ref" in refs/heads/*|refs/tags/*) ;; *) continue ;; esac
  case "$ref" in *'^{}') continue ;; esac
  LEASES="$LEASES --force-with-lease=$ref:$old"
  if git show-ref --verify --quiet "$ref"; then
    REFSPECS="$REFSPECS $ref:$ref"
  elif grep -qxF "$ref" "$WORK/delete-refs.txt"; then
    REFSPECS="$REFSPECS :$ref"
  else
    echo "Ref $ref became empty after filter-repo; confirm deleting :$ref in $WORK/delete-refs.txt — ABORT, nothing pushed"
    exit 1
  fi
done < "$WORK/remote-refs.txt"

git push --atomic $LEASES origin $REFSPECS || { echo "atomic leased push refused (remote moved) — nothing changed; re-run from Step 1"; exit 1; }  # gbrain-allow-shared-tree-git: confirmed history purge of a private clone, every ref leased to its Step 1 sha

git ls-remote origin 'refs/heads/*' 'refs/tags/*' | while read -r sha ref; do
  case "$ref" in *'^{}') continue ;; esac
  [ "$sha" = "$(git rev-parse "$ref" 2>/dev/null || true)" ] \
    || { echo "unexpected or unrewritten remote ref $ref ($sha) — STOP and re-run from Step 1"; exit 1; }
done
echo "Atomic leased push verified."
```

## Step 4 — Log Deletion to the PERSONAL Brain (Never the Shared Repo)

Append under `## Data Deletions` in `$PERSONAL_REAL/daily/notes/YYYY-MM-DD.md`:
UTC timestamp, purged paths, commit count, and `$BACKUP_PATH`. Keep
`$BACKUP_PATH` for ~30 days until all collaborators have re-cloned and
`gbrain doctor` is green, then remove it only with user confirmation. Contact
your Git host to purge host-retained refs (`refs/pull/*`, caches, forks).
