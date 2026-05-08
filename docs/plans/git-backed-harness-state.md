# Plan: Git-backed brain state

**Architecture reference:** [../tenants/pages.md](../tenants/pages.md). Read that first — this plan is the execution arc for the design it describes.

**Status:** scoped, not started. Each milestone below is a standalone PR-sized chunk with its own test plan.

**Prerequisite:** [data-model-cleanup.md](data-model-cleanup.md) should land first. That plan renames the catalog `Brains → Plans` and splits `Machine` into its own table (tenants gain a `current_machine_id` FK; `machine_id`/`volume_id`/`host`/`port`/`gbrain_ref` come off the tenant row). This plan is the *data* half of "machine dies, recreate the brain elsewhere" — the cleanup plan is the *identity* half, and the two compose. The schema this plan assumes reflects that post-cleanup state.

## What we're building

A tenant's source-of-truth data (markdown pages, workflows, tools, openclaw history, non-secret configs) lives in a git repo inside the container, gets committed on meaningful agent actions, and is pushed to a private remote we host. From this foundation we can build a Time Machine-style timeline UI (undo / roll-forward / branch-for-proposals) and a private-by-default page sharing system.

The non-goals right now: user-owned GitHub/GitLab repos (northstar), offline readers (northstar), branching UX for autopilot (v3+). Keep scope narrow until the foundation is proven.

## Prerequisites to validate before writing code

Any of these coming back wrong reshapes the plan. 20–60 minutes each.

- [ ] **Pglite rebuild-from-pages is real and clean.** Boot a tenant, let it write pages, `rm -rf` the pglite directory, restart the container, confirm gbrain reindexes and behavior is equivalent. If it's partial/lossy, we need to revisit whether pglite is really "derived" or requires its own snapshot path.
- [ ] **Openclaw state survey.** Watch `/data/.openclaw/` on a running tenant over a session of use. Classify each file: source-of-truth (commit), secret (DB), or derived (ignore). Specifically: is there state outside `history/` and the known config JSONs that matters?
- [ ] **Git-in-container feasibility.** Does gbrain tolerate `.git/` sitting in its data directory, or do its file watchers choke on git's internals? (Likely fine, worth confirming.)

## Milestones

Dependencies: (1) blocks everything. (2) blocks (4). Others mostly independent once (1) lands.

### 1. Git substrate in the container

Make the tenant container a git working tree.

- Entrypoint initializes a bare repo in the source-of-truth paths on first boot (idempotent — skip if `.git/` exists).
- `.gitignore` excludes the derived-cache box (pglite, embeddings) and the secret files.
- Supervised process watches the source-of-truth paths for changes; debounces and commits with a placeholder message.
- Commits are attributed to a per-tenant identity (`brain-<slug>@gbrain.local`) — human and tenant distinguishable in `git log`.

**Tests:**
- Starting a fresh tenant creates a repo with the right `.gitignore`.
- Writing a page produces a commit within N seconds of the debounce window.
- `.pglite` writes do not produce commits.
- Re-bootstrapping an existing tenant (idempotency): no repo reinitialization, no history loss.

**Acceptance:** a tenant can be used normally; `git log` inside the container shows a history of changes.

### 2. Git remote infrastructure

A private git host for tenant repos.

- Decide: Gitea (feature-complete, has LFS if we ever want it, web UI we can repurpose for admin) vs. bare git over SSH (simpler, no web UI). Recommend **Gitea** — cheap ops, and the built-in web UI buys us admin surface for free.
- One repo per tenant, keyed on slug.
- Control plane creates the remote repo at tenant provisioning time (extend `ProvisionJob`).
- Container pushes on commit (supervised process; retry with backoff on failure).
- Push credentials live in a Cloak-encrypted column on the tenant row, injected as a container env var.

**Tests:**
- Provisioning a tenant creates a matching repo on the git host.
- A commit in the container reaches the remote within N seconds.
- Network failure during push retries without data loss.
- Tearing down a tenant also archives (not deletes — retention policy TBD) the remote repo.

**Acceptance:** a tenant's brain is durably stored off-volume.

### 3. Agent-authored commit messages

Replace the placeholder commits from milestone 1 with meaningful messages.

- Agent or supervised process generates a commit message per meaningful action ("Added notes from call with Sarah Chen," "Autopilot: organized 12 emails into summary").
- Commit granularity is "one thing a human would name" — not per-tool-call, not per-session.
- External side effects (emails sent, events created) get a tag in the commit message so the UI can surface the "not reversible outside" warning.

**Open design question:** does the agent emit the message, or does a post-processor summarize the diff? Agent-emitted is more accurate; post-processor is independent of agent changes. Probably start with agent-emitted and fall back if it's brittle.

**Tests:**
- A single agent action produces a single commit.
- External-effect actions carry a recognizable tag.
- Commit messages are human-legible (spot-check via real usage, not automatable).

**Acceptance:** `git log` reads as a plain-English diary.

### 4. Timeline UI

The user-facing view of the history, with undo + jump-to-point-in-time.

- New LiveView route: `/brain/history`.
- Renders commits from the tenant's repo as a timeline (agent-authored messages, timestamps, external-effect badge).
- Per-entry **Undo** button: `git revert <sha>` + trigger index rebuild.
- **Jump to** shortcuts: "1 hour ago," "Yesterday," "Last week," "Pick a point..."
- After rollback: surface roll-forward via a symmetric "Restore to present" affordance (backed by reflog).
- External-effect commits render with an honest warning: *"Undoing removes this from your brain's memory — the outside action itself can't be undone."*

**Tests:**
- Timeline lists recent commits from a seeded repo.
- Clicking undo reverts the commit and triggers a rebuild job.
- Roll-forward works after a rollback.
- External-effect commits render the warning.

**Acceptance:** a non-technical user can recover from "my brain stored something wrong" without knowing the word "git."

### 5. Sharing — private by default, explicit public links

Per-page sharing through the control plane.

- New table: `shared_pages` (tenant_id, page_path, share_token, created_at, revoked_at, view_count).
- New controller/LiveView: `/p/<token>` — resolves token → tenant + page, fetches MD via adapter.exec, renders via Earmark (same config as chat: `escape: true, smartypants: false`), caches by token with TTL + invalidation on agent push.
- Share toggle in the brain UI: generate link, show URL, revoke.
- "What have I shared?" list.
- Cross-references to unshared pages render as `(private — not shared)`, never as live links.

**Tests:**
- `GBrain.Tenants.Sharing.share/2` creates a record with a unique 128-bit token.
- `/p/<token>` returns rendered HTML; `/p/<revoked-token>` returns 404.
- Raw HTML in a shared page's markdown is escaped.
- Links to unshared pages in a shared page render as placeholders.
- Revocation takes effect immediately (no cache leak past `revoked_at`).

**Acceptance:** a user can share one page with someone outside the system, revoke it, and trust both operations.

### 6. Workflows and tools as MD+frontmatter

Formalize the shapes the user writes alongside pages.

- Decide frontmatter schema for workflows and tools (needs conversation with Garry — these may already have conventions in gbrain).
- Ensure the UI can read/edit both the same way it reads/edits pages.
- Ensure they get tracked by the same git substrate (no special-case code).

**Tests:** TBD once schemas are locked.

**Acceptance:** user state beyond "things the brain knows" — the things the brain *does* and the tools it uses — is versioned alongside pages.

### 7. Branching for autopilot proposals

Autopilot proposes big changes on a branch, user reviews before merging.

- Autopilot kicks off a branch (`autopilot/<action-slug>-<date>`) for ambitious actions.
- Reviews surface in the UI as "Your brain has an idea" with a plain-language diff summary.
- Accept → merge to main (fast-forward); Discard → delete the branch.
- Zero git vocabulary in the UI — "try this change" / "keep it" / "discard it."

**Open question:** what qualifies as ambitious enough for a branch vs. a direct commit? Probably a size threshold or an explicit autopilot flag.

### 8. Public-read-from-remote optimization

Serve `/p/<token>` directly from the git remote, so the control plane never round-trips to the tenant container for public reads.

- Control plane fetches page content via the git host's API or a worker clone instead of `adapter.exec`.
- Keeps all existing security properties; removes tenant container from the public-read hot path.

**Acceptance:** a shared page going semi-viral does not wake the tenant container.

### Northstar (not scoped here, but the direction)

- **BYOG (bring your own git):** user points their tenant at a GitHub/GitLab/self-hosted repo they own instead of our default remote. UI stays git-vocabulary-free for non-technical users; technical users get the escape hatch.
- **Offline reader / native app:** a client clones the repo and renders pages + timeline with no server. The git substrate makes this feasible without us building new APIs.

Both depend on milestones 1–2 being solid and have their own design work when we get there.

## Open questions

- Commit granularity in practice — is agent-emitted per-action granular enough, or do we end up with commit storms? Only usage answers this.
- Retention on the git remote — do we keep every tenant's history forever? Policy decision at the remote infra layer.
- Abuse / cost vectors on public sharing — rate limits, abuse reporting, takedown flow. Probably fine to defer until first incident, but worth keeping in mind.
- Secrets hygiene — how do we make it *impossible* for `auth-profiles.json` to accidentally end up tracked? `.gitignore` is necessary but not sufficient; probably add a pre-commit hook that hard-rejects known secret filenames.

## What success looks like

A user who reports "my brain stored something wrong yesterday" can:
1. Open the timeline.
2. See the exact moment it happened, in plain English.
3. Click undo (or jump to a prior point).
4. Be back to a good state in seconds, with zero knowledge of what git is.

That's the bar. Everything in milestones 1–4 exists to make that sentence true.
