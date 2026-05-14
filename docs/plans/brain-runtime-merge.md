# Plan — Bundle OpenClaw + GBrain into the Brain runtime, mothership owns the public API

## Goal

The Brain (`GBrain.Memory`) runtime becomes "OpenClaw with GBrain inside" — the exact shape Garry ships and runs upstream — packaged into one Dockerfile. Mothership puts an API above it. The Harness (`GBrain.Harness`) product stays distinct in the UI + schema; it's just another consumer of the mothership API, alongside Claude Desktop and any other external MCP client.

## Why now

We're shipping. Two things hurt today:

1. **Upstream pace.** Inline-mode `put_page`, `source_markdown_slug` for DB-only brains, and other patches need to land in `garrytan/gbrain` and Garry can't merge them on our schedule. Owning the API surface ourselves cuts the dependency.
2. **Implicit cross-machine coupling.** OpenClaw integrates with gbrain through the `openclaw-to-gbrain-host` plugin; in today's split that plugin reaches gbrain over MCP across the network from one runtime to another. Garry's own setup runs gbrain *inside* openclaw — same process, library-level integration. We mirror that. The Brain image now ships the way Garry ships, no clever composition on our side.

## Shape

```
[ External clients ]                    Claude Desktop, ChatGPT, openclaw, etc.
[ GBrain.Harness ]                      Agent product, MCP client like any other
        │
        │  MCP over HTTPS
        ▼
[ Mothership (Elixir) ]                 /brains/:id/mcp, /sse, file uploads,
                                        workspace UI. Implements protocols.
        │
        │  HTTP over <app>.flycast (private; shared-secret auth)
        ▼
[ Brain runtime image (one container) ]
   supervisord
     ├── postgres
     ├── openclaw            ← Garry's shape
     └── gbrain (library)    ← runs inside openclaw's process, as upstream

   /data volume:  postgres, gbrain markdown, uploaded files, claw state
```

The Harness consumes the same mothership MCP every other external client does. No special wire between the Harness and a Brain.

## What is and isn't changing

| | Today | After |
|---|---|---|
| `GBrain.Memory` schema | A row | Same row |
| `GBrain.Harness` schema | A row | Same row |
| Memory's runtime image | `gbrain-runtime-gbrain` (postgres + `gbrain serve --http`) | new combined image (postgres + openclaw + gbrain bundled as upstream ships) |
| Harness's runtime image | `gbrain-runtime-openclaw` | unchanged here; might collapse to the combined image later |
| External MCP at `/brains/:id/mcp` | Mothership proxies to brain's `gbrain serve` | Mothership *implements* MCP; calls into the brain runtime over flycast |
| Harness → Brain communication | (no wire today; Harness has its own gbrain via openclaw) | Harness's openclaw points at mothership's public MCP for any brain it wants to read/write |
| Mothership↔brain protocol | Public HTTP MCP + OAuth pairing | Openclaw's gateway protocol over private flycast; shared-secret auth |
| Workspace UI (Lately/People/…) | Unchanged | Unchanged |
| Fork patches (`bradgessler/gbrain`) | Carrying inline-mode + SSE patches | Reverted to clean upstream |

## Target architecture

```
External agents (Claude Desktop, openclaw, ChatGPT, etc.)
    │
    │  MCP over HTTPS
    ▼
┌─────────────────────────────────────────────────────────┐
│  Mothership (Elixir)                                    │
│                                                         │
│   ├── MCP server     (NEW — implements MCP tools)       │
│   │   /brains/:id/mcp, /sse, /messages                  │
│   │                                                     │
│   ├── Upload API     (NEW — file → markdown → harness)  │
│   │   POST /workspace/brains/:id/files                  │
│   │                                                     │
│   ├── Workspace UI   (existing — Lately / People / ... )│
│   │                                                     │
│   └── Internal client  ── calls harness over flycast    │
│                            (private; no public IP)      │
└─────────────────┬───────────────────────────────────────┘
                  │
                  │  HTTP over <app>.flycast
                  ▼
┌─────────────────────────────────────────────────────────┐
│  Combined brain runtime image  (one container)          │
│                                                         │
│   supervisord                                           │
│     ├── postgres                  (data daemon)         │
│     ├── claw-gateway              (slim plugin set)     │
│     ├── gbrain CLI                (library, on-demand)  │
│     └── internal API              (TBD — see Q1 below)  │
│                                                         │
│   /data (volume):                                       │
│     /data/postgres/...    gbrain's facts, pages, embeds │
│     /data/files/...       raw uploaded files            │
│     /data/.gbrain/...     gbrain config                 │
│     /data/claw/...        openclaw state                │
└─────────────────────────────────────────────────────────┘
```

One image, one process model, one volume. The mothership owns the public-facing MCP and HTTP surfaces; the harness exposes a private internal API only the mothership talks to. Postgres stays because the mothership reads facts while ingest writes them — pglite's single-file lock would serialize the UI behind every long-running extract.

## What we tear out

- The **proxy-shape** of external MCP. `MemoryProxyController` stops being a transparent forwarder to gbrain's HTTP surface and is replaced by a mothership-implemented MCP server (see "What we build"). External agents still hit `/brains/:id/mcp` — they just hit *us*, not the brain.
- OAuth `client_credentials` pairing between mothership and brain. `Memories.Pairing`, `Memories.TokenCache`, `internal_client_id`/`internal_client_secret_enc` fields all go away. The mothership→harness channel is private flycast traffic; we authenticate it with a shared secret in the image's env, not OAuth.
- The `bradgessler/gbrain` fork's inline-mode `put_page` patch (commit b8e43d2). The mothership's MCP server implements `put_page` itself; the underlying gbrain CLI returns whatever, we shape our own response.
- The legacy SSE transport patch on the fork. Mothership's MCP server speaks both transports directly.
- The dual runtime image build path. One `Dockerfile`, one runtime image, one plan tier.
- The openclaw plugins we don't use (TBD list — gather during Phase 2).

## What we build

- One new combined runtime image. Working name `gbrain-runtime` (deprecates `gbrain-runtime-gbrain` and `gbrain-runtime-openclaw`).
- **Mothership MCP server.** Implements the MCP tool surface external agents expect (`list_pages`, `put_page`, `search`, `recall`, …). Each tool body calls the harness's internal API for the data plane. Mothership-implemented = we add tools, change semantics, enforce auth without forking gbrain. Lives at `lib/gbrain_web/mcp/` as its own module set.
- **Harness internal API.** Private HTTP surface inside the runtime that the mothership calls. Specifics in Q1 below — the three real options are (a) keep `gbrain serve --http` private-only behind flycast, (b) a custom openclaw plugin, or (c) a thin new Bun script alongside claw. All three are local code; the mothership doesn't care which.
- **Mothership ingestion API.** `POST /workspace/brains/:id/files`. Accepts uploads, persists raw to the volume, converts to markdown, writes via the harness's internal API, returns the fact summary. This is *both* a web-UI surface (drag-and-drop on Records) *and* an MCP tool (we add `upload_file` to our MCP server impl).
- File-conversion pipeline. Pandoc as the workhorse (handles PDF / DOCX / HTML / RTF / EPUB as one subprocess). Readability + turndown fallback for messy HTML. Plain markdown passes through untouched.
- A `Memories.put_file` context function that wraps the conversion + write + read-back steps. Called by both the LV uploader and the MCP tool implementation.
- The Settings page on a brain gains a file-upload surface so non-technical users can drop a PDF into a brain.

## What stays unchanged

- The brain workspace UI (Lately / People / Person / Timeline / Records) — reads facts from Postgres exactly the same way today's `Memories.list_facts` does.
- The brain → harness schema split. `Memory` is still its own row + product SKU; `Harness` is still its own. They just happen to share a runtime image now. We can revisit this if the duplication starts hurting.
- The `Machines` facade. Compute provisioning stays exactly as it is — adapter API doesn't change.
- The auth / org / billing flows. Brain provisioning still flows through Stripe → Oban → `Memories.provision`.

## Phased commits

Each phase is a single PR that compiles + passes tests on its own. Revert by reverting that PR.

### Phase 1 — Mothership ingestion API (no image changes yet)

Build the ingestion endpoint against the *current* runtime image. Even on today's image, `gbrain put` works via `Machines.exec` because the gbrain CLI is already installed in `gbrain-runtime-gbrain`. So we prove the API end-to-end on existing infra before touching Docker.

- `POST /workspace/brains/:id/files` route + controller (or LiveView uploader).
- `Memories.put_file(memory, file)` — receives a binary + filename, exec's pandoc, exec's `gbrain put`, returns the result.
- Pandoc as a host-side subprocess on the mothership Fly machine. (Add to mothership Dockerfile.)
- Tests: upload a markdown file end-to-end against a stubbed brain.
- Drag-and-drop on the brain's Records page hits the new API. Existing markdown-upload path migrates first.

Validates: file → md → `gbrain put` → facts in postgres → workspace UI shows them. No image work yet.

### Phase 2 — Combined runtime image

Now flip the runtime. New Dockerfile that bakes claw + gbrain + postgres into one image, with supervisord running all three.

- New `docker/runtimes/gbrain-combined/Dockerfile` (or rename `gbrain` → it).
- `supervisord.conf` adds the `[program:claw-gateway]` block alongside `[program:postgres]`.
- Plugin trim: openclaw's plugin allowlist gets cut to the set we actually need. List TBD — gather during the work.
- `priv/plans/brain-starter/plan.md` pin updates to the new image.
- Existing brain 2 wiped + reprovisioned. (Annoying but bounded — only one real brain on staging.)
- Memory schema migration drops `internal_client_id`, `internal_client_secret_enc`. Pairing module deleted. Token cache deleted.

Validates: the runtime image actually works with both daemons + the gbrain CLI all sharing one Postgres on one volume.

### Phase 3 — Rewrite external MCP as a mothership-implemented server

External `/brains/:id/mcp` still works for Claude Desktop, openclaw, etc., but mothership *implements* the protocol instead of proxying. Each MCP tool calls the harness's internal API for the data plane.

- New `GBrainWeb.MCP.Server` (or similar) — handles JSONRPC framing, tool dispatch, auth, both Streamable HTTP and legacy SSE.
- Tool impls call the same `Memories.put_file` / `Memories.list_facts` / etc. that the web UI uses. One data plane, two front doors (web UI + MCP).
- Delete the old `MemoryProxyController` proxy code, the OAuth pairing module, the token cache.
- Revert the brain Dockerfile's `GBRAIN_REPO` from `bradgessler/gbrain` back to `garrytan/gbrain` at a clean upstream sha — neither fork patch is needed once we own the MCP surface.
- External MCP auth: the bearer tokens external agents present are now mothership-issued (we own the token table, the issue/revoke flow, scope checks). Today they're upstream-gbrain-minted; migration is per-connection.

Validates: no fork dependency, no upstream HTTP MCP surface in the runtime image, every external agent reconnects through tokens we own.

### Phase 4 — Polish

- File-conversion robustness (PDF tables, image-only PDFs, scanned docs).
- A "what was uploaded recently" surface in the brain workspace.
- Settings page CTA for uploading.
- Failure modes doc: what to do when pandoc bails on a corrupt file.

## Open questions (deferred to impl time)

- **Schema collapse.** Do we eventually merge `Memory` and `Harness` into one schema? Not in this plan — the SKUs stay distinct because their pricing and feature set differ. The merge becomes a refactor later if duplication hurts.
- **Plugin list to keep on claw.** TBD during Phase 2. Default: keep `web_fetch`, `subagent`, drop everything specific to ingestion shapes we'll do mothership-side.
- **Image variant for openclaw-only product.** When (if) we ship a "claw harness without a brain" SKU, do we bake gbrain in anyway (smaller image surface) or have a stripped variant? Defer until that SKU is real.
- **Markdown sources for facts back-pointers.** With `gbrain put` writing to the local DB, `source_markdown_slug` on facts now resolves cleanly (no MCP, so the prompt-injection skip rule doesn't fire). Confirms our facts will carry the page back-link the workspace UI wants. Cross-check during Phase 1.

## Resolved questions

- **Engine: Postgres.** Concurrent reads matter — the mothership UI needs to read facts while extracts are running. pglite's single-writer lock would serialize them.
- **External MCP: keep, but mothership-implemented.** External agents (Claude Desktop, openclaw, ChatGPT, custom) still connect at `/brains/:id/mcp`. The mothership *implements* the MCP protocol instead of proxying. We own the tool surface, the auth model, and the response shapes.
- **Existing brain 2: wipe + reprovision.** The pages + facts are test data. Reproducible from the SJC bulk-load script.
- **Brain workspace UI: unchanged.** No fork-specific call paths in `Memories.list_facts`/`list_entities`. The protocol experiment (parked on `experiment/brain-endpoint-protocol`) doesn't return.
- **Mothership↔harness channel: private only.** flycast (no public IP) + shared-secret auth in env. OAuth between mothership and harness was overkill — mothership is the only client.

## First commit

`POST /workspace/brains/:id/files` accepting a markdown file, exec'ing `gbrain put`, returning the result. Against today's image, on a feature branch. About 80 lines plus tests. Proves the ingestion seam before any Docker work.
