# company-brainify: purge an existing shared repo's history

Phase 5 Path B of [company-brainify](SKILL.md) for ONE case only: an existing
shared team repository that already contains sensitive history. Read this whole
file before Step 1. Each Step 1 preflight allocates an **exclusive** directory
`$WORK` (never overwriting an earlier preflight) and computes an immutable
`PURGE_PLAN_SHA256` binding `RUN_ID`, `SHARED_REPO_URL`, `DEFAULT_BRANCH`,
pinned `remote-refs.txt`, and `REVIEW_MANIFEST` that Step 3 verifies before
touching any remote.

**Prerequisites:** `gbrain`, `git` (2.30+ with `--atomic` and
`--force-with-lease`), `python3`, `rsync`, `realpath`, `sha256sum` (or
`shasum`), and `git-filter-repo`.

## Step 1 — Preflight, Bind Reviewed Revision, Mirror Backup, and Preview Diff (ZERO Remote Writes)

Place a repository **write freeze** (blocking pushes and **new branch/tag/ref
creation** by collaborators, CI, and bots) BEFORE Step 1 `ls-remote` and keep
it active through Step 3 push and post-push ref verification. No push happens in
Step 1. Credential-bearing HTTP(S) URLs, unexpected push URL rewrites
(`pushInsteadOf`/`insteadOf`/separate `pushurl`), custom remote refs, and
unrepresentable pathnames are rejected before Step 2, remote refs are pinned and
verified against the exact `$SOURCE_REV` commit you reviewed in Phases 1–4, and
an untouched mirror-clone backup is verified locally before Step 2.

```bash
set -euo pipefail
: "${BRAINIFY_RUN_ENV:?set BRAINIFY_RUN_ENV from Run Setup}"
source "$BRAINIFY_RUN_ENV"
for bin in gbrain git python3 rsync realpath git-filter-repo; do
  command -v "$bin" >/dev/null || { echo "missing required tool: $bin — ABORT"; exit 1; }
done

: "${RUN_ID:?RUN_ID missing — re-run Run Setup}"
: "${SOURCE_REV:?SOURCE_REV missing — cannot verify reviewed commit, ABORT}"
: "${SHARED_REPO_URL:?set SHARED_REPO_URL to the shared team repo remote}"
if printf '%s' "$SHARED_REPO_URL" | grep -qiE '^https?://[^/]*@'; then
  echo "SHARED_REPO_URL must not contain embedded HTTP credentials — ABORT"; exit 1
fi
if [ -n "$PERSONAL_ORIGIN" ] && [ "$(norm_url "$SHARED_REPO_URL")" = "$(norm_url "$PERSONAL_ORIGIN")" ]; then
  echo "SHARED_REPO_URL matches personal brain origin ($(norm_url "$PERSONAL_ORIGIN")) — ABORT"; exit 1
fi
if [ -d "$SHARED_REPO_URL" ] && [ "$(realpath "$SHARED_REPO_URL")" = "$PERSONAL_REAL" ]; then
  echo "SHARED_REPO_URL resolves to personal sync.repo_path ($PERSONAL_REAL) — ABORT"; exit 1
fi

# Allocate an EXCLUSIVE per-preflight directory and snapshot reviewed manifest + export list inside it
WORK="$RUN_DIR/purge-work-$(date -u +%Y%m%d-%H%M%SZ)-$$-$RANDOM"
(umask 077; mkdir "$WORK")
(umask 077; cp "$REVIEW_MANIFEST" "$WORK/reviewed.sha256"; cp "$EXPORT_LIST" "$WORK/export-list.txt")
(cd "$STAGING" && verify_manifest "$WORK/reviewed.sha256")
MANIFEST_SHA256="$(hash_one "$WORK/reviewed.sha256" | awk '{print $1}')"

# 1. Pin live remote refs FIRST, reject custom refs that retain history, and verify mirror backup
git ls-remote "$SHARED_REPO_URL" > "$WORK/remote-refs.txt"
BAD_REFS="$(awk '$2 != "HEAD" && $2 !~ /^refs\/(heads|tags|pull)\//' "$WORK/remote-refs.txt")"
[ -z "$BAD_REFS" ] || { printf 'unexpected custom remote refs could retain old history — delete/inspect them first, ABORT:\n%s\n' "$BAD_REFS"; exit 1; }

BACKUP_PATH="$WORK/shared-history-backup.git"
git clone --mirror "$SHARED_REPO_URL" "$BACKUP_PATH"
chmod 700 "$BACKUP_PATH"
git -C "$BACKUP_PATH" log -1 >/dev/null || { echo "backup unreadable — ABORT"; exit 1; }

# 2. Clone working copy, verify sole effective push URL (guard pushInsteadOf/insteadOf/pushurl), and verify remote matches pinned refs + $SOURCE_REV
git clone "$SHARED_REPO_URL" "$WORK/shared"
cd "$WORK/shared"
PUSH_CFG="$(git config --get-all remote.origin.pushurl || true)"
[ -z "$PUSH_CFG" ] || { echo "unexpected separate remote.origin.pushurl configured — ABORT"; exit 1; }
PURLS="$(git remote get-url --push --all origin)"
[ "$(printf '%s\n' "$PURLS" | sed '/^$/d' | wc -l | tr -d ' ')" = "1" ] || { echo "expected 1 effective push URL — ABORT"; exit 1; }
PURL="$(printf '%s\n' "$PURLS" | sed -n '1p')"
if printf '%s' "$PURL" | grep -qiE '^https?://[^/]*@'; then
  echo "effective push URL must not contain embedded HTTP credentials — ABORT"; exit 1
fi
[ "$PURL" = "$SHARED_REPO_URL" ] || { echo "effective push URL differs from approved SHARED_REPO_URL (check pushInsteadOf/insteadOf) — ABORT"; exit 1; }
[ -z "$PERSONAL_ORIGIN" ] || [ "$(norm_url "$PURL")" != "$(norm_url "$PERSONAL_ORIGIN")" ] || { echo "effective push URL matches personal origin — ABORT"; exit 1; }
[ ! -d "$PURL" ] || [ "$(realpath "$PURL")" != "$PERSONAL_REAL" ] || { echo "effective push URL resolves to personal sync.repo_path — ABORT"; exit 1; }
git ls-remote origin | cmp -s - "$WORK/remote-refs.txt" \
  || { echo "remote moved during backup/clone — ABORT, re-run Step 1"; exit 1; }

DEFAULT_BRANCH="$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || git rev-parse --abbrev-ref HEAD)"
git checkout "$DEFAULT_BRANCH"
LEASE="$(awk -v b="refs/heads/$DEFAULT_BRANCH" '$2 == b {print $1}' "$WORK/remote-refs.txt")"
[ -n "$LEASE" ] || { echo "could not resolve remote SHA for $DEFAULT_BRANCH — ABORT"; exit 1; }
if [ "$LEASE" != "$SOURCE_REV" ]; then
  echo "remote $DEFAULT_BRANCH ($LEASE) moved ahead of reviewed revision ($SOURCE_REV) — ABORT and re-audit new commits first"
  exit 1
fi

# 3. Inventory ALL historical paths NUL-safely (-z), rejecting control/quote/backslash names that C-quoting could corrupt
git log --all --name-only -z --pretty=format: | python3 -c '
import re, sys
raw = sys.stdin.buffer.read()
paths = sorted({p.decode("utf-8", "surrogateescape") for p in raw.split(b"\x00") if p})
bad = [p for p in paths if any(c in p for c in ("\t", "\n", "\r", chr(34), "\\"))]
if bad:
    sys.stderr.write(f"unrepresentable historical pathnames ({len(bad)}) require manual inspection — ABORT\n")
    sys.exit(1)
scan_re = re.compile(r"^(people|meetings|daily|companies|projects|analysis)/")
open(sys.argv[1], "w", encoding="utf-8").write("\n".join(paths) + ("\n" if paths else ""))
open(sys.argv[2], "w", encoding="utf-8").write("\n".join(p for p in paths if not scan_re.match(p)) + "\n")
open(sys.argv[3], "w", encoding="utf-8").write("\n".join(p for p in paths if not p.endswith(".md")) + "\n")
tops = sorted({(p.split("/", 1)[0] + "/") if "/" in p else p for p in paths})
open(sys.argv[4], "w", encoding="utf-8").write("\n".join(tops) + ("\n" if tops else ""))
' "$WORK/all-historical-paths.txt" "$WORK/outside-scan-dirs.txt" "$WORK/historical-non-md.txt" "$WORK/purge-paths.txt"

# Non-Markdown files in HEAD not already audited/kept on EXPORT_LIST: refuse silent deletion unless explicitly approved
if [ -s "$RUN_DIR/meta/non-md-files.txt" ] && [ "${ALLOW_NON_MD_PURGE:-0}" != "1" ]; then
  UNAUDITED_NON_MD="$(LC_ALL=C comm -23 <(LC_ALL=C sort -u "$RUN_DIR/meta/non-md-files.txt") <(LC_ALL=C sort -u "$EXPORT_LIST"))"
  if [ -n "$UNAUDITED_NON_MD" ]; then
    printf 'unaudited non-Markdown files exist in HEAD (add audited files to EXPORT_LIST + re-stage/hash, or set ALLOW_NON_MD_PURGE=1 after user review) — ABORT:\n%s\n' "$UNAUDITED_NON_MD"
    exit 1
  fi
fi

# Compute immutable plan digest binding remote URL, default branch, pinned refs, and reviewed manifest
(umask 077; {
  printf 'RUN_ID=%s\nSHARED_REPO_URL=%s\nDEFAULT_BRANCH=%s\nLEASE=%s\nMANIFEST_SHA256=%s\n' \
    "$RUN_ID" "$SHARED_REPO_URL" "$DEFAULT_BRANCH" "$LEASE" "$MANIFEST_SHA256"
  cat "$WORK/remote-refs.txt"
} > "$WORK/plan-binding.txt")
PURGE_PLAN_SHA256="$(hash_one "$WORK/plan-binding.txt" | awk '{print $1}')"

PURGE_RUN_ENV="$WORK/purge.env.sh"
(umask 077; cat > "$PURGE_RUN_ENV" <<EOF
source $(printf '%q' "$RUN_DIR/env.sh")
SHARED_REPO_URL=$(printf '%q' "$SHARED_REPO_URL")
WORK=$(printf '%q' "$WORK")
BACKUP_PATH=$(printf '%q' "$BACKUP_PATH")
DEFAULT_BRANCH=$(printf '%q' "$DEFAULT_BRANCH")
LEASE=$(printf '%q' "$LEASE")
MANIFEST_SHA256=$(printf '%q' "$MANIFEST_SHA256")
PURGE_PLAN_SHA256=$(printf '%q' "$PURGE_PLAN_SHA256")
PURGE_PATHS_FILE=$(printf '%q' "$WORK/purge-paths.txt")
EOF
)
echo "Step 1 complete (ZERO remote writes). Bind Step 3 with: PURGE_RUN_ENV=$PURGE_RUN_ENV EXPECTED_RUN_ID=$RUN_ID EXPECTED_PLAN_SHA=$PURGE_PLAN_SHA256 WRITE_FREEZE_CONFIRMED=1"
```

## Step 2 — STOP. Present Confirmation Card and Wait for Typed "yes" or "do it"

Never rewrite or push without explicit typed confirmation ("yes" or "do it";
"ok"/"sure" are not consent). Never render raw credential-bearing URLs on the
confirmation card (Step 1 rejects embedded HTTP credentials on
`$SHARED_REPO_URL`, and the Guard line displays normalized
`$(norm_url "$PERSONAL_ORIGIN")`). Show the user:

```text
DATA DELETION & REMOTE PUBLISH — Confirmation Required

Run binding (immutable):
  RUN_ID:            $RUN_ID
  PURGE_RUN_ENV:     $PURGE_RUN_ENV
  MANIFEST_SHA256:   $MANIFEST_SHA256
  PURGE_PLAN_SHA256: $PURGE_PLAN_SHA256
What:  1) Rewrite git history locally across ALL historical top-level directories
          and root files listed in $PURGE_PATHS_FILE, recreating $DEFAULT_BRANCH
          as ONE clean orphan commit holding ONLY the SHA-256-verified HEAD tree.
       2) Atomically force-push $DEFAULT_BRANCH and delete every approved
          non-default branch/tag on $SHARED_REPO_URL under exact Step 1 leases.
Target: $SHARED_REPO_URL (branch $DEFAULT_BRANCH, pinned at reviewed SHA $LEASE)
Guard:  Verified remote URL has no embedded HTTP credentials, sole effective push URL
        matches $SHARED_REPO_URL, and != personal brain origin ($(norm_url "$PERSONAL_ORIGIN"))
Backup: Untouched mirror clone verified readable at $BACKUP_PATH
Write freeze: REQUIRED — keep a repository write freeze active (blocking pushes AND
        new branch/tag/ref creation by collaborators, CI, and bots) from Step 1
        ls-remote through Step 3 push and post-push verification. Pass
        WRITE_FREEZE_CONFIRMED=1 into Step 3 only once the freeze is active.
Historical non-Markdown files removed/purged: [list from $WORK/historical-non-md.txt or "none"]
Historical paths outside 6 standard dirs: [list from $WORK/outside-scan-dirs.txt or "none"]
Refs pinned in $WORK/remote-refs.txt:
  refs/heads/$DEFAULT_BRANCH  $LEASE  recreate as single clean orphan commit
  [every other branch/tag: becomes empty after full-tree purge — MUST be explicitly approved for deletion in $WORK/delete-refs.txt]
Risk while this card waits: any teammate push to a pinned ref causes the atomic
      --force-with-lease push to fail closed (nothing pushed; re-run from Step 1).
      Because --force-with-lease cannot guard newly created refs pushed between
      ls-remote and the atomic push, the write freeze MUST cover new ref creation through
      post-push verification. Host-retained refs (refs/pull/*, forks, caches)
      require Git host support GC.
Proceed? (yes/no)
```

## Step 3 — Local Rewrite, Pre-Push Verification, and Atomic Leased Push (Only After Typed "yes")

Pass the exact `PURGE_RUN_ENV`, `EXPECTED_RUN_ID`, `EXPECTED_PLAN_SHA`, and
`WRITE_FREEZE_CONFIRMED=1` from the Step 2 confirmation card so neither
concurrent runs nor a retried Step 1 preflight can redirect an earlier approval
and pushes never proceed without an active write freeze covering new ref creation:

```bash
set -euo pipefail
: "${PURGE_RUN_ENV:?set PURGE_RUN_ENV from the approved Step 2 confirmation card}"
: "${EXPECTED_RUN_ID:?set EXPECTED_RUN_ID from the approved Step 2 confirmation card}"
: "${EXPECTED_PLAN_SHA:?set EXPECTED_PLAN_SHA from the approved Step 2 confirmation card}"
source "$PURGE_RUN_ENV"
[ "$RUN_ID" = "$EXPECTED_RUN_ID" ] || { echo "RUN_ID mismatch ($RUN_ID != $EXPECTED_RUN_ID) — ABORT"; exit 1; }
ACTUAL_PLAN_SHA="$( (printf 'RUN_ID=%s\nSHARED_REPO_URL=%s\nDEFAULT_BRANCH=%s\nLEASE=%s\nMANIFEST_SHA256=%s\n' \
  "$RUN_ID" "$SHARED_REPO_URL" "$DEFAULT_BRANCH" "$LEASE" "$(hash_one "$WORK/reviewed.sha256" | awk '{print $1}')"; cat "$WORK/remote-refs.txt") | hash_one /dev/stdin | awk '{print $1}' )"
[ "$ACTUAL_PLAN_SHA" = "$EXPECTED_PLAN_SHA" ] || { echo "PURGE_PLAN_SHA256 mismatch (target, refs, or manifest changed) — ABORT"; exit 1; }
[ "${WRITE_FREEZE_CONFIRMED:-0}" = "1" ] || { echo "repository write freeze covering pushes and new ref creation must be active through post-push verification (set WRITE_FREEZE_CONFIRMED=1) — ABORT"; exit 1; }
if printf '%s' "$SHARED_REPO_URL" | grep -qiE '^https?://[^/]*@'; then
  echo "SHARED_REPO_URL must not contain embedded HTTP credentials — ABORT"; exit 1
fi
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
# For every non-default branch/tag the user explicitly approved deleting on the Step 2 card:
#   echo "refs/heads/<branch>" >> "$WORK/delete-refs.txt"; git branch -D "<branch>"
#   echo "refs/tags/<tag>" >> "$WORK/delete-refs.txt"; git tag -d "<tag>"

# Preserve clean reviewed staging files in $WORK/clean
CLEAN="$WORK/clean"
rm -rf "$CLEAN" && (umask 077; mkdir -p "$CLEAN")
rsync -a --no-links "$STAGING/" "$CLEAN/"
(cd "$CLEAN" && verify_manifest "$WORK/reviewed.sha256")

# Strip ALL history of every directory AND root-level file recorded in $PURGE_PATHS_FILE
[ -s "$PURGE_PATHS_FILE" ] || { echo "PURGE_PATHS_FILE empty — ABORT"; exit 1; }
git-filter-repo --paths-from-file "$PURGE_PATHS_FILE" --invert-paths --force

# Always recreate $DEFAULT_BRANCH as ONE fresh orphan commit containing ONLY $CLEAN (never reuse pre-purge branch history)
git checkout --orphan "clean-orphan-tmp-$$"
git rm -rf --ignore-unmatch . >/dev/null 2>&1 || true
git branch -D "$DEFAULT_BRANCH" 2>/dev/null || true
git branch -m "$DEFAULT_BRANCH"

# Re-add ONLY verified clean tree as ONE clean commit
rsync -a --no-links --delete --exclude='.git' "$CLEAN/" "./"
git add -A  # gbrain-allow-shared-tree-git: single-writer history-rewrite clone verified against $EXPORT_LIST
tracked=$(git -c core.quotePath=false ls-files | LC_ALL=C sort)
expected=$(LC_ALL=C sort -u "$WORK/export-list.txt")
[ "$tracked" = "$expected" ] || { echo "tracked files do not match reviewed EXPORT_LIST exactly — ABORT"; exit 1; }
git commit -m "Sanitize: re-add verified clean team brain"
git remote add origin "$SHARED_REPO_URL"

# PRE-PUSH VERIFICATION GATE (all checks must pass BEFORE touching remote!)
# Verify committed HEAD paths, modes, and blob hashes directly (never working tree)
python3 - "$WORK/reviewed.sha256" <<'PY'
import hashlib, subprocess, sys
m = {}
for l in open(sys.argv[1], encoding="utf-8"):
    l = l.rstrip("\r\n")
    if not l: continue
    if len(l) < 67 or l[64:66] not in ("  ", " *"):
        sys.exit(f"malformed manifest line: {l!r} — ABORT")
    m[l[66:]] = l[:64].lower()
c = {}
for rec in subprocess.check_output(["git", "-c", "core.quotePath=false", "ls-tree", "-r", "-z", "HEAD"]).split(b"\0"):
    if not rec: continue
    meta, pb = rec.split(b"\t", 1)
    mode, typ, oid = meta.decode("ascii").split(" ")
    p = pb.decode("utf-8")
    if mode not in ("100644", "100755") or typ != "blob":
        sys.exit(f"non-regular git object in HEAD ({mode} {typ} {p}) — ABORT")
    c[p] = oid
if sorted(c) != sorted(m):
    sys.exit(f"committed HEAD tree does not match approved manifest (extra={sorted(set(c)-set(m))}, missing={sorted(set(m)-set(c))}) — ABORT")
for p, h in m.items():
    if hashlib.sha256(subprocess.check_output(["git", "cat-file", "blob", c[p]])).hexdigest() != h:
        sys.exit(f"committed blob hash mismatch for {p} — ABORT")
PY
total_commits="$(git rev-list --all --count)"
[ "$total_commits" = "1" ] || { echo "expected exactly 1 clean commit across all refs, found $total_commits — ABORT, nothing pushed"; exit 1; }
git -C "$BACKUP_PATH" log -1 >/dev/null || { echo "backup unreadable — ABORT, nothing pushed"; exit 1; }

git ls-remote origin | cmp -s - "$WORK/remote-refs.txt" \
  || { echo "remote moved during rewrite — ABORT, nothing pushed, re-run from Step 1"; exit 1; }

# Bind sole effective push URL (guard pushInsteadOf, insteadOf, and separate remote.origin.pushurl matching Path A)
PUSH_CFG="$(git config --get-all remote.origin.pushurl || true)"
[ -z "$PUSH_CFG" ] || { echo "unexpected separate remote.origin.pushurl configured — ABORT, nothing pushed"; exit 1; }
FETCH_URL="$(git remote get-url origin)"
PURLS="$(git remote get-url --push --all origin)"
[ "$(printf '%s\n' "$PURLS" | sed '/^$/d' | wc -l | tr -d ' ')" = "1" ] || { echo "expected 1 effective push URL — ABORT, nothing pushed"; exit 1; }
PURL="$(printf '%s\n' "$PURLS" | sed -n '1p')"
if printf '%s' "$PURL" | grep -qiE '^https?://[^/]*@'; then
  echo "effective push URL must not contain embedded HTTP credentials — ABORT, nothing pushed"; exit 1
fi
[ "$PURL" = "$FETCH_URL" ] || { echo "effective push URL differs from origin fetch URL (check pushInsteadOf) — ABORT, nothing pushed"; exit 1; }
if [ -n "${SHARED_REPO_URL:-}" ]; then
  [ "$PURL" = "$SHARED_REPO_URL" ] || { echo "effective push URL differs from approved SHARED_REPO_URL (check insteadOf/pushInsteadOf) — ABORT, nothing pushed"; exit 1; }
fi
if [ -n "${PERSONAL_ORIGIN:-}" ] && command -v norm_url >/dev/null 2>&1; then
  [ "$(norm_url "$PURL")" != "$(norm_url "$PERSONAL_ORIGIN")" ] || { echo "effective push URL matches personal origin — ABORT, nothing pushed"; exit 1; }
fi
if [ -n "${PERSONAL_REAL:-}" ] && [ -d "$PURL" ]; then
  [ "$(realpath "$PURL")" != "$PERSONAL_REAL" ] || { echo "effective push URL resolves to personal sync.repo_path — ABORT, nothing pushed"; exit 1; }
fi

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

git ls-remote origin | while read -r sha ref; do
  case "$ref" in HEAD|*'^{}'|refs/pull/*) continue ;; esac
  case "$ref" in
    refs/heads/*|refs/tags/*)
      [ "$sha" = "$(git rev-parse "$ref" 2>/dev/null || true)" ] \
        || { echo "unexpected or unrewritten remote ref $ref ($sha) — write freeze violated; STOP and re-run from Step 1"; exit 1; }
      ;;
    *)
      echo "unexpected custom remote ref $ref ($sha) created during purge — write freeze violated; STOP and inspect/delete before re-running Step 1"
      exit 1
      ;;
  esac
done
echo "Atomic leased push verified."
```

## Step 4 — Log Deletion to the PERSONAL Brain (Never the Shared Repo)

Append under `## Data Deletions` in `$PERSONAL_REAL/daily/notes/YYYY-MM-DD.md`:
UTC timestamp, `$RUN_ID`, `$PURGE_PLAN_SHA256`, purged paths, commit count,
and `$BACKUP_PATH` (plus any earlier aborted-run `purge-work-*` backups under
`$RUN_DIR`). Keep `$BACKUP_PATH` for ~30 days until all collaborators have
re-cloned, rebuilt their serving database/facts index, and confirmed
`gbrain doctor` is green, then remove all `purge-work-*` backups under
`$RUN_DIR` only with user confirmation. Contact your Git host to purge
host-retained refs (`refs/pull/*`, caches, forks).
