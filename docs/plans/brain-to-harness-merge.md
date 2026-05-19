# Plan — Collapse Memory into Harness

**One product: Harness.** Harness is OpenClaw with gbrain installed
inside it (already true in `docker/runtimes/openclaw/` — gbrain init's
in pglite mode on first boot and registers as a stdio MCP server).
Delete every trace of `GBrain.Memory` as a separate product —
schemas, LiveViews, routes, plans, runtime image, mix tasks, the
external-agent MCP proxy, all of it.

This supersedes every prior framing:

- The earlier "bundle a new harness image with Postgres + gbrain serve
  --http" idea (reverted in 41a3851).
- `brain-runtime-merge.md` (Brain stays distinct, Harness is one of
  many MCP clients). Dead.
- The earlier draft of this doc that called for porting brain UI
  surfaces (Lately/People/Records/Timeline) to Harness. The agent has
  gbrain over MCP and the chat UI is the surface — we don't need
  parallel non-chat browsing views in V1.

## What the harness is

- OpenClaw gateway on port 18789, warm process for chat.
- gbrain installed at `/opt/gbrain`, initialized at first boot in
  pglite mode at `/data/.gbrain/brain.pglite`.
- gbrain registered as openclaw's stdio MCP server
  (`openclaw mcp set gbrain '{"command":"gbrain","args":["serve"]}'`).
  The agent reads + writes the brain through MCP.
- `openclaw-to-gbrain-host` plugin on port 18790 serves
  `/gbrain/notes` (read-only markdown listing + content) and
  `/gbrain/cron` (cron job listing) over HTTP+JWT for the workspace
  UI (Notes tab + Schedule tab).
- All durable state under `/data` (volume): pglite db, markdown
  notes, openclaw config, anthropic auth.

The UI surfaces on `/workspace/harnesses/:harness_id/*` are:
**Chat · Notes · Schedule · Settings**. That's it for V1.

## What gets deleted

| Concept | Files |
|---|---|
| `GBrain.Memory` context | `lib/gbrain/memories.ex`, `lib/gbrain/memories/` (all of it) |
| Memory workers | `lib/gbrain/workers/{provision,delete}_memory.ex` |
| Memory LiveViews | `lib/gbrain_web/live/workspace/memory_*.ex` (12 files) |
| Memory sidebar | `lib/gbrain_web/components/memory_sidebar.ex` |
| External MCP proxy | `lib/gbrain_web/plugs/memory_proxy.ex` + `/brains/:id/{mcp,sse,messages}` routes |
| Brain workspace routes | `/workspace/brains/*` (everything under it) |
| Brain billing flow | `/checkout/brain` controller action + the `~p"/checkout/brain"` link |
| Brain plan tier | `priv/plans/brain-starter/` |
| Brain runtime image | `docker/runtimes/gbrain/` |
| Brain mix tasks | `lib/mix/tasks/gbrain.brain.*` (info / exec / ssh / tail / probe / delete / upgrade / inference.* / smoke.brain_harness) |
| Brain DB tables | `memories`, `memory_entitlements`, `memory_external_clients`, `memory_mcp_sessions` (if persisted) |
| Brain boundary exports | `Memories.*` entries in `lib/gbrain.ex` |
| Brain customer docs | `priv/content/docs/brain/*` is **kept** — that's customer-facing branding under the `/docs/brain/` URL. Reflag if the wording becomes wrong. |
| Brain workspace UI plan | `docs/plans/brain-workspace-structure.md` (proposed UI for a product that no longer exists) |
| Brain failure-modes doc | `docs/brain-failure-modes.md` — fold any still-relevant entries into `harness-failure-modes.md`, then delete |

## What stays the same

- `docker/runtimes/openclaw/` — unchanged. Already does the right
  thing.
- `Harnesses.*` context — gains nothing new in V1. The chat, notes,
  schedule, and settings surfaces already work against it.
- `Machines` facade — unchanged.
- `harnesses` schema — unchanged. Drop `internal_client_id` and
  `internal_client_secret_enc` if they exist (the reverted pairing
  fields). Run `git log -p lib/gbrain/harnesses/harness.ex` against
  the worktree to confirm they didn't get committed back in.

## Phase order

Atomic commits, callers-first so each commit compiles + tests pass.

### Phase 0 — Plan + worktree hygiene

1. This plan doc (current commit).
2. **Rebase worktree onto current main.** The worktree branched off
   before five unrelated commits landed (gbrain.io rename,
   email-signin, channels removal, Fly-Client-IP, plan doc). Rebase
   collapses the duplicate plan-doc commit and the reverted
   scaffolding chain.

### Phase 1 — Drop the external MCP surface

3. Delete `/brains/:id/mcp`, `/brains/:id/sse`, `/brains/:id/messages`
   routes from the router (`lib/gbrain_web/router.ex`).
4. Delete `lib/gbrain_web/plugs/memory_proxy.ex` +
   `lib/gbrain_web/cache_body_reader.ex` (if only used by the proxy).
5. Delete `lib/gbrain/memories/external_client.ex` and
   `lib/gbrain/memories/mcp_sessions.ex`.
6. Drop their tests.

### Phase 2 — Drop /workspace/brains/\* routes + LiveViews

7. Delete `/workspace/brains/*` live routes from the router.
8. Delete `lib/gbrain_web/live/workspace/memory_*_live.ex` (12 files)
   + `memory_access.ex` + `memory_sidebar.ex`.
9. Drop their tests.

### Phase 3 — Drop billing + plan tier

10. Delete `Billing.CheckoutController.brain` action + its template
    + the route.
11. Delete `priv/plans/brain-starter/`.
12. Drop `~p"/checkout/brain"` references (org dashboard, marketing,
    docs).

### Phase 4 — Drop workers + tasks

13. Delete `lib/gbrain/workers/provision_memory.ex` +
    `lib/gbrain/workers/delete_memory.ex`.
14. Delete every `lib/mix/tasks/gbrain.brain.*.ex`. (The operator
    accesses the harness via `mix gbrain.harness.*` going forward —
    add a thin set of equivalents if any are missing.)
15. Delete `lib/mix/tasks/gbrain.smoke.brain_harness.ex` (or rename
    + retarget at harness-only).

### Phase 5 — Drop context module

16. Delete `lib/gbrain/memories.ex` + everything under
    `lib/gbrain/memories/`. Scrub `Memories.*` boundary exports from
    `lib/gbrain.ex`.
17. Drop `Memories`-related calls in `lib/gbrain/wipe.ex`,
    `lib/gbrain/health_monitor.ex`, `lib/gbrain/fleet*`,
    `lib/gbrain/inference*`, `lib/gbrain/infra/adapters/fly.ex`,
    `lib/gbrain/plans.ex`. Each is small — Memory was the duplicate
    half of every "machine + entitlement" path.

### Phase 6 — Drop schemas + DB tables (irreversible migration)

18. Irreversible migration (raise `Ecto.MigrationError "irreversible: …"`
    in `down/0` per `CLAUDE.md`): drops `memories`,
    `memory_entitlements`, and any remaining `memory_*` tables.
19. Drop `harnesses.internal_client_id` +
    `harnesses.internal_client_secret_enc` if they're still on the
    schema (revert chain may have left them off — verify).

### Phase 7 — Drop the runtime image

20. Delete `docker/runtimes/gbrain/`. The HEALTHCHECK + VOLUME
    runtime-image tests (`test/gbrain/runtime_images_test.exs`) auto-
    scope to whatever runtimes exist; no test churn needed.
21. Drop `mix gbrain.runtime.build` / `.publish` flags that
    reference `gbrain`, if any.

### Phase 8 — Plan docs + failure-modes cleanup

22. Delete `docs/plans/brain-workspace-structure.md`,
    `docs/plans/brain-runtime-merge.md`.
23. Fold any still-relevant brain failure-modes into
    `docs/harness-failure-modes.md`, delete
    `docs/brain-failure-modes.md`.
24. Update `CLAUDE.md`: the Terminology table loses the "Brain (UI) /
    Memory (code)" row. Key modules table loses every `Memories.*`
    entry. The Stack / Web layer / Compute layer sections lose Memory
    references. The Catalog layout, Operating remote targets, and
    Guardrails sections are unchanged.

### Phase 9 — Stripe Customer Portal link

25. Workspace settings: button linking to a server-generated
    `Stripe.BillingPortal.Session.create/1` URL. One controller
    action, one button. Plan changes + payment-method updates +
    cancellation all happen on Stripe's side.

### Phase 10 — Staging deploy + iterate

26. Build + publish the openclaw runtime image (it's unchanged but
    confirm the publish path works).
27. Deploy mothership to staging. Run `./gb staging mix gbrain.wipe --reconcile`
    (or whatever the harness equivalent is post-Phase 4).
28. Smoke-test via workspace UI: sign up, create org, pay, provision
    harness, chat with it, drop a note (markdown upload), confirm it
    persists across a manual machine restart.
29. Iterate on whatever breaks. Doc each failure in
    `docs/harness-failure-modes.md` while it's fresh.

## Out of scope

- **External agent connection (Claude Desktop, ChatGPT, Cursor).**
  Parked on `experiment/claude-desktop-oauth`. Bring it back if a
  customer asks. The deletion of the external MCP proxy in Phase 1
  doesn't preclude reviving it — the parked branch builds the OAuth
  pairing dance on Harness directly anyway.
- **Brain-content browsing UIs (Lately / People / Records / Timeline).**
  The chat with the agent is the surface; agents have MCP access to
  the brain. If a user wants to browse facts/entities without
  chatting, that's a future feature.
- **Group chat UI.** Today's `HarnessChatLive` (single human ↔ agent)
  stays as is.
- **Customer-data migration.** Staging is wipable; production has no
  data.

## Critical invariants the cutover must preserve

- **Compile gates.** `mix compile --warnings-as-errors` stays green
  after each commit.
- **Boundary rules.** `lib/gbrain.ex` boundary declaration drops the
  removed-module exports — and no module that imported the removed
  context survives the cutover.
- **Migration reversibility.** Every migration before Phase 6 is
  reversible. Phase 6's drop is explicitly marked irreversible per
  `CLAUDE.md`.
- **Test coverage.** Every deleted LiveView's test file gets deleted
  with it. No orphan tests. `mix test` stays green.
- **`mix migrations.check`** stays green: every pre-Phase-6 migration
  rolls back; Phase 6 raises the documented `irreversible:` error
  rather than crashing.
- **Secret-scan + boundary gates** in CI keep passing.

## Files to write

- `priv/repo/migrations/<ts>_drop_memory_tables.exs` (Phase 6,
  irreversible).
- `lib/gbrain_web/controllers/workspace/billing_portal_controller.ex`
  (Phase 9). One action.

## Files to delete (rough order, callers first)

```
lib/gbrain_web/router.ex                     # routes (edit, not delete)
lib/gbrain_web/plugs/memory_proxy.ex
lib/gbrain_web/cache_body_reader.ex          # if proxy-only
lib/gbrain_web/live/workspace/memory_*.ex    # 12 LiveViews + access + sidebar
lib/gbrain_web/components/memory_sidebar.ex
lib/gbrain_web/controllers/billing/checkout_controller.ex   # edit: drop brain action
priv/plans/brain-starter/
lib/gbrain/workers/provision_memory.ex
lib/gbrain/workers/delete_memory.ex
lib/mix/tasks/gbrain.brain.*.ex
lib/mix/tasks/gbrain.smoke.brain_harness.ex
lib/gbrain/memories.ex
lib/gbrain/memories/
lib/gbrain.ex                                # edit: drop Memories.* exports
lib/gbrain/wipe.ex                           # edit
lib/gbrain/health_monitor.ex                 # edit
lib/gbrain/fleet*.ex                         # edit
lib/gbrain/inference*.ex                     # edit
lib/gbrain/infra/adapters/fly.ex             # edit
lib/gbrain/plans.ex                          # edit
docker/runtimes/gbrain/
docs/plans/brain-workspace-structure.md
docs/plans/brain-runtime-merge.md
docs/brain-failure-modes.md                  # after folding into harness-failure-modes.md
CLAUDE.md                                    # edit
```

## Sequencing note for the human

This worktree is 5 commits behind current main and carries a revert
chain (e849cfd / fc9d5f5 / 026b6f3 / 41a3851) from the earlier
bundled-image direction. Rebase onto current main and drop the
revert chain via `rebase --interactive` before starting Phase 1.

The keeper commit on this branch worth preserving across the rebase
is **623921d** (HEALTHCHECK + VOLUME /data structural tests on
runtime Dockerfiles). Everything else either duplicates main or is a
reverted dead end.
