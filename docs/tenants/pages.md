# Pages

How a tenant's data actually lives — the source of truth, what's derived, what's a secret, and how the user interacts with their brain's history.

*"Pages"* in this doc is shorthand for **every markdown-plus-frontmatter document the user owns inside their brain** — not only the things the brain knows (pages proper), but also workflows the user wants the brain to run, tools the brain can use, and the prompts that drive those tools. The ambition is that as much user state as possible lives in this format.

For the tenant schema and state machine see [README.md](README.md). For upgrades and the volume-safety contract see [upgrades.md](upgrades.md).

> **Status:** this describes the target architecture. The three-box model is conceptually enforced today (pglite is on the volume, secrets are in Postgres), but the **git substrate, history UI, sharing system, and user-owned-repo story are not built yet.** Do not grep for code that implements them — this doc is the design we're building toward.

## The three-box model

A tenant's on-disk state splits into three boxes with different guarantees. Every path under `/data` or in the tenant row belongs to exactly one box.

| Box | What's in it | Storage | Guarantee |
|-----|--------------|---------|-----------|
| **Source of truth** | Everything the user owns as markdown-plus-frontmatter: brain pages, workflows, tools, tool prompts, plus openclaw conversation history and non-secret config (`config.json`, `mcp.json`) | Git repo on the volume, pushed to a private remote | Versioned, diffable, rollback / roll-forward / branch |
| **Derived cache** | pglite SQLite index, embedding vectors | Files on the volume, rebuilt from the source-of-truth box | Ephemeral. Losing this is a rebuild, not data loss. |
| **Secrets** | OAuth tokens, agent credentials, `mcp_token` | Postgres, Cloak-encrypted on the tenant row | Never on disk, never in git, re-injected into the container at boot |

The contract: **if everything but the source-of-truth box is lost, the user loses "a few minutes for the index to rebuild" and nothing else.** That's the recovery guarantee we're designing around, and it shapes every other decision below.

Notes on specific paths:

- `/data/.gbrain/pages/` — source of truth. The brain's knowledge, as markdown + frontmatter. Dual-audience by design: the agent reads it via pglite/embeddings/MCP; a human can `cat` it and understand.
- `/data/.gbrain/workflows/` — source of truth. Sequences the user wants the brain to run. MD + frontmatter.
- `/data/.gbrain/tools/` — source of truth. Tool definitions + prompts that drive them. MD + frontmatter.
- `/data/.gbrain/brain.pglite/` — derived cache. A SQLite-style directory. Indexes pages for query. Rebuildable.
- `/data/.gbrain/embeddings/` — derived cache. Vector index over pages. Rebuildable.
- `/data/.openclaw/history/` — source of truth. Text-ish conversation log. Lives in the repo.
- `/data/.openclaw/{config,mcp}.json` — source of truth (config subset). Lives in the repo.
- `/data/.openclaw/agents/main/agent/auth-profiles.json` — **secret.** Never in the repo. Re-injected from the tenant row on boot.

Exact path layout for workflows and tools is not locked in yet — they may live under `.gbrain/` or `.openclaw/`, and the frontmatter schemas are TBD. The commitment is *shape* ("MD + frontmatter, in git, per artifact"), not specific directory names.

## Markdown + frontmatter is the universal primitive

The same format — structured fields in YAML frontmatter, human-facing content in the markdown body — is used at every layer of gstack:

- `priv/abilities/<id>/ability.md` — what the product sells (shipped by us).
- `priv/brains/<id>/brain.md` — the sellable tier + its Dockerfile (shipped by us).
- `/data/.gbrain/pages/<slug>.md` — what the brain knows (written by the agent, owned by the user).
- `/data/.gbrain/workflows/<slug>.md` — what the user wants the brain to do (owned by the user).
- `/data/.gbrain/tools/<slug>.md` — how the brain extends itself (owned by the user).

One primitive, one mental model, one substrate (git works for all of them). The rule is always: **structured data in frontmatter, prose in markdown body, sibling files for anything that isn't either.** This isn't a style choice — it's the reason the whole model composes. Any new user-owned artifact that needs to be versioned, shared, or rolled back should reach for this shape before inventing a new one.

## Git is the substrate for source-of-truth

The brain's source-of-truth box lives in a git repo initialized on the volume and pushed to a private remote we host (Gitea or a bare git server, per-tenant repo keyed by slug). A supervised process in the container debounces writes and commits them.

The key property: **each commit is one meaningful action the brain took,** with a commit message written by the agent itself — *"Added notes from call with Sarah Chen,"* *"Autopilot: organized 12 emails into summary page,"* *"Updated profile for Marcus Lee."* Not file-level ("wrote 3 files"), not per-tool-call ("called gmail.list_messages"). The unit is "one thing a human would name."

Result: `git log` is a diary of what the brain learned and did. That log is simultaneously:

- The backup (push it to a remote)
- The audit trail (what did my brain do last Tuesday?)
- The undo history (revert this commit)
- The debugging surface (when did this fact get stored?)

## Rollback, roll-forward, branch

These are the three capabilities that fall out of git being the substrate, exposed to the user as a **Time Machine-style timeline UI**. Git vocabulary (*branch*, *merge*, *sha*) never surfaces in the UI — we only expose the power it unlocks.

- **Rollback** — scrub the timeline backward, pick a point, "go back here." Implementation: `git reset` to that commit, let the container rebuild the derived-cache box from the rolled-back pages. Fast for recent points (reindex the delta); a few seconds for older points (full rebuild). UX hides the difference with a spinner.

- **Roll-forward** — after a rollback, `git reflog` keeps the post-rollback commits reachable, so "I went back too far, bring the afternoon back" is a real operation. This is strictly better than Time Machine, which is one-way. The UI treats it symmetrically: ⟵ Earlier / Later ⟶ until the user commits to "this is the present."

- **Branch** — autopilot can propose large changes on a branch (`autopilot/inbox-reorg-2026-04-21`) without polluting main. The user sees a "Your brain has an idea — want to see?" surface, reviews the proposed changes in plain language, and either **accepts** (merge to main) or **discards** (delete branch). Zero commit-then-revert churn. Also useful for "try two approaches and compare."

## External side effects are not reversible

Rolling back the repo removes a fact from the brain's memory. It does **not** unsend an email the brain sent, undo a calendar event it created, or revoke a Slack message it posted. The UI must honestly distinguish *brain memory* (reversible) from *actions the brain took in the world* (not).

Commits from the agent should tag external-effect actions so the UI can surface the warning: *"Undoing this will remove it from your brain's notes, but the email it sent to sarah@example.com can't be unsent."* Hand-waving this creates a confusing mental model and, eventually, an angry user.

## Sharing — private by default, explicit public links

Pages are private by default. Nothing in a tenant's repo is reachable from the public internet: the git remote is a private origin we host, the tenant container has no public inbound port, and the control plane gates every read by session.

The user can explicitly share an individual page by generating a public link. The model is Notion-ish but stricter:

- **Per-page**, not folder or whole-brain.
- **Unguessable token** in the URL (`/p/<128-bit-token>`). No sequential ids.
- **Read-only**. Public viewers render markdown as HTML. No comments, no edits, no duplication.
- **Revocable at any time**, with immediate effect (no cached-past-revocation).
- **Cross-references to unshared pages** render as `(private — not shared)` placeholders, not dead links. A shared page doesn't leak the existence of adjacent private pages.
- **Visible share list in the UI** — the user always knows what they've shared and can revoke from one place.

### Where the public endpoint lives

Public reads resolve through the **control plane**, not the tenant container:

```
GET /p/<token>
  └─► control plane looks up shared_pages[token]
        ├─► fetches page content (from tenant via adapter.exec, or
        │    later: directly from the git remote)
        ├─► renders markdown to HTML (Earmark, same as chat replies:
        │    escape: true, smartypants: false)
        ├─► caches by token with TTL; invalidates on agent push
        └─► returns HTML
```

Three things this buys us:

1. **Sleepy tenant containers stay sleepy** under public traffic. If a shared page goes semi-viral, the user's brain doesn't get woken a thousand times.
2. **The tenant data plane has no public-facing ingress** — a cleaner security boundary. Public viewers never touch the tenant network.
3. **Aggressive caching is safe** because pages only change on agent commits. We can invalidate precisely.

An eventual move: serve public reads directly from the git remote — the control plane still renders and gates, but doesn't round-trip to the tenant container. Same security boundary, less coupling on the hot path.

### Data model (planned, not built)

```
shared_pages
  tenant_id        FK
  page_path        e.g. "people/sarah-chen.md"
  share_token      random 128-bit, unique, indexed
  created_at
  revoked_at       nil if active
  view_count       optional, shown to user for transparency
```

API shape (planned):

```elixir
GStack.Tenants.Sharing.share(tenant, page_path)    # → {:ok, url}
GStack.Tenants.Sharing.revoke(share)               # → :ok
GStack.Tenants.Sharing.list(tenant)                # → [share, ...]
```

## Northstar: user-owned git

**Not a v1 feature, but the direction this architecture is chosen to reach.** Because the brain's source of truth is already a plain git repo of markdown + frontmatter, a handful of things become possible once we're ready to expose them:

- **Bring your own git.** A user can point their tenant at a GitHub repo they own (or a GitLab repo, or a self-hosted Gitea) instead of our default private remote. Their brain is genuinely theirs — they can clone it, browse it on GitHub, back it up with whatever tools they already use.
- **We still provide the default.** Non-technical users never see this option. They get a private remote we run, no decisions to make, no knowledge of git required. Technical users who *want* to own their data can flip the switch.
- **Offline note reader.** Someone clones the repo and opens the markdown in any editor, viewer, or static-site generator. No running server, no API, no auth dance — just files. The repo-as-format means "read your brain on a plane" works without us building anything. A native app that renders the pages with a timeline view can sit on top of the repo with zero git vocabulary in its UI (commits become "moments," branches become "drafts," etc.).
- **Export / import.** "Give me my brain" is `git clone` and we're done. "Migrate from another tool" is push some markdown files into the repo.
- **Portability across providers.** The repo is the contract. A user — or we, at Fly → metal time — can move compute wherever, because the source of truth is addressable independently.

The non-technical user never encounters the word *git.* The UI says "timeline," "undo," "share," "your brain." The git-native properties are underneath, earning their keep by making the above features cheap or free when we get to them.

## Relationship to the volume-safety contract

The [volume-safety contract](upgrades.md#volume-safety-contract--enforced-in-three-layers) says user data survives upgrades. Under the three-box model, that guarantee is *stronger than necessary* for the derived cache — losing pglite on upgrade would be fine, we'd just rebuild. But the contract stays: destroying the volume destroys the source-of-truth box too, because the git repo lives on the volume. `Volume.user_data_paths/0` lists the paths that must not be destroyed; in three-box terms, that set is "source of truth + derived cache where losing it is expensive." The safer rule continues to be "never destroy the volume during upgrade."

When we push the git repo to a remote, the volume-safety contract can weaken — at that point the remote *is* the source-of-truth store, and the volume is a local working copy we could afford to lose. But we're not there yet.

## What's built vs. what's planned

Built today:
- Tenant volume exists, pglite lives on it.
- Secrets live in Cloak-encrypted columns on the tenant row.
- `GStack.Tenants.Volume` lists the paths that must not be destroyed.
- `GStack.Tenants.reset_brain/1` is the only explicit path that wipes source-of-truth data.

Not built (design only, in rough priority order):
1. **Git substrate**: initialize a repo in the container, supervised commit-on-agent-write, remote push. Foundation for everything below.
2. **Git remote infrastructure**: per-tenant repo on our git host, push from container.
3. **Timeline UI**: list of commits as human-readable actions, undo per-entry + jump-to-point-in-time.
4. **Sharing**: `shared_pages` table, `/p/<token>` endpoint, per-page share toggle in the UI.
5. **Workflows / tools as MD+frontmatter**: formalize the schemas + paths, let the UI read/write them alongside pages.
6. **Branching for autopilot proposals**: the "your brain has an idea" review flow.
7. **Public-read-from-remote optimization**: serve shared pages without touching the tenant.
8. **Northstar — bring your own git**: user can point their tenant at a GitHub/GitLab/self-hosted repo they own.

See `docs/plans/` for concrete scoping docs on individual items as they come up for build.
