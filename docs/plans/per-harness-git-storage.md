# Per-harness git storage

Store each harness's scripts, notes, markdown, configs in a per-tenant git repo. Postgres holds pointers only.

## Why
- It's already files in `/workspace`.
- History, diff, revert come free.
- Agents (openclaw) already speak files.

## Layout

```
control plane:
  git-storage/brain-<id>.git    # bare, source of truth (on a Fly volume in prod)

postgres (brains table, new cols):
  git_repo_path TEXT
  head_sha      TEXT
  last_commit_at TIMESTAMPTZ
```

```
container:
  /workspace                    # checkout
  origin = bare repo (bind-mount in dev, HTTPS in prod)
```

## Modules
- `GBrain.Harnesses.Storage` — public API: `read/3`, `write/4`, `list/2`, `history/3`, `revert/3`.
- `GBrain.Harnesses.StorageServer` — one GenServer per brain under `Harnesses.Supervisor`, serializes all writes.
- `GBrain.Infra.Git` — leaf adapter (libgit2 NIF or `System.cmd("git", …)`). Web never calls it directly.

## Flows

**Web write:** LiveView → `Storage.write/4` → `StorageServer` → commit to bare repo → notify container to pull via control channel.

**Agent write:** `/workspace` post-write hook → `git push` to bare. Bare's `post-receive` publishes a `files_changed` PubSub event → LiveView refreshes; `StorageServer` updates cached `head_sha`.

**Web read:** `git show HEAD:path` on bare repo. No container exec.

## Concurrency
- All writes funnel through the per-harness `StorageServer`.
- Agent pushes go to bare directly; serialized via repo lock + post-receive notification.
- V1 conflict policy: last-write-wins. Revisit if it bites.

## Container sync
- **Dev (Docker):** bind-mount bare repo at `/srv/repo.git`. Container pulls on tick + after every agent commit.
- **Prod (Fly):** bare repo on control-plane volume, container clones over HTTPS at provision, pushes/pulls via short-lived per-harness token. Defer until Docker path is solid.

## V1 scope
- Bare repos on control-plane disk, Docker adapter only.
- LiveView: file tree, markdown viewer with history, in-browser edit for `.md`.
- No branches, no merge UI — single linear history.
- Backfill migration: for each existing brain, init bare repo, snapshot current `/workspace` as initial commit.

## V2 (deferred)
- Fly adapter sync over HTTPS.
- Per-tier repo size quota.
- Branching for agent vs human writes if conflicts become real.

## Tests
- Round-trip write/read through `StorageServer`.
- Concurrent writes serialize.
- Bare repo bootstrap on brain create + on backfill.
- Post-receive → PubSub → LiveView update.
- Revert restores prior content.
- Boundary: web module referencing `Infra.Git` fails compile.

## Open questions
- Bare-repo durability on Fly machine restarts: dedicated volume vs. periodic snapshot to object storage?
- Agent push auth: per-harness SSH key or short-lived HTTP token?
- Do we expose `.git` history to users in the UI, or just "versions"?
