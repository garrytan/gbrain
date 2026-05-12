# End-to-end smoke: openclaw harness ↔ hosted brain

Walks through the loop the product is built on — an openclaw harness
in this org reading and writing a hosted brain over MCP. Two faces:

- **Full UI walkthrough** (this doc): click through every step.
- **One-shot CLI**: provision via UI, then run
  `BRAIN=<id> HARNESS=<id> mix gbrain.smoke.brain_harness` —
  attaches, drives a put_page + get_page, verifies the page exists
  in the brain, prints PASS / FAIL. Same wire, less clicking.

Status: ✅ wire validated end-to-end (legacy SSE proxy + attach UI
landed 2026-05-12). Both the brain and the harness use the runtime
images built locally via `mix gbrain.runtime.build`.

## Prereqs

- `mix gbrain.server` is running. The mothership listens on
  `http://localhost:4300`.
- Both runtime images are built and tagged for dev:
  ```bash
  mix gbrain.runtime.build gbrain     # brain runtime (gbrain serve --http)
  mix gbrain.runtime.build openclaw   # agent runtime
  ```
  The brain image must include the legacy SSE transport patch
  (pinned in `docker/runtimes/gbrain/Dockerfile` against the
  `bradgessler/gbrain` fork, commit `bb015e4`).
- Docker is up. `docker ps` should run without errors.
- An Anthropic API key is set in the encrypted dev credentials
  (otherwise the harness's openclaw can't produce a tool-call response
  to drive the brain).

## Steps

### 1. Sign in and create an org

1. Open <http://localhost:4300/>.
2. Sign in via Google OAuth.
3. Create an org (any name).

The user signing in becomes the org's admin and Stripe payor.

### 2. Provision a brain

1. From the org dashboard, click **+ New brain** (or follow the
   "Brain" pricing path).
2. Pick a plan, walk through Stripe Checkout with the test card
   `4242 4242 4242 4242` / any future expiry / any CVC.
3. After success you're routed back to the workspace; the brain row
   shows `provisioning…` for ~10–30s while Docker pulls and the
   pairing dance runs.
4. Wait until the brain detail page shows the green **Running** pill
   in the header. `docker ps` should now show a `gbrain-b<N>`
   container.

Verify from a separate terminal:
```bash
mix gbrain.brain.info BRAIN=<id>
# expects: machine.status: running, paired: yes, L1+L2 healthy
```

### 3. Provision a harness

1. Same dashboard, click **+ New harness**.
2. Same Stripe test-card flow.
3. Wait for `Running`. `docker ps` now also shows `gbrain-h<M>`.

### 4. Mint a connection token AND attach it to the harness

This is the new one-click flow.

1. Open the brain's **Connections** page
   (`/workspace/brains/<brain-id>/connections`).
2. In **New connection**, name it something like
   "Research harness" and click **Create connection**.
3. The full-page credentials view appears. Scroll past the
   token / Claude Desktop / openclaw sections to **Attach to a
   harness**.
4. The harness you just provisioned is in the list. Click
   **Attach** next to it. A success line appears:
   `✓ Attached to <harness name>`.

That click ran, inside the harness container:

```bash
openclaw mcp set brain-<brain-id> '{
  "url": "http://localhost:4300/brains/<brain-id>/sse",
  "headers": {"Authorization": "Bearer gb_ext_..."}
}'
```

The token bytes are now only in the harness's openclaw config — never
on your clipboard, never in your shell history.

5. Click **Done — back to connections**.

### 5. Confirm the wire from inside the harness

```bash
docker exec gbrain-h<M> openclaw mcp list
# brain-<brain-id>
```

### 6. Drive a roundtrip from the harness

1. Open the harness's chat page
   (`/workspace/harnesses/<harness-id>`).
2. Send:

   > Save a note titled "smoke" with the content "hello from the
   > harness" to my brain. Then read it back to me.

3. The agent should call `put_page` then `get_page` against the
   `brain-<brain-id>` MCP server and respond with the content.

While the agent is acting, refresh the brain's Connections page —
the connection row shows a green **Connected** badge (count > 0) for
the duration of the openclaw SSE session.

### 7. Verify on the brain side

1. Open the brain's **Notes** page
   (`/workspace/brains/<brain-id>/notes`).
2. There should be a page titled `smoke` (probably under `inbox/`)
   with the content the agent wrote.

Done. Data moved harness → brain (`put_page`) and brain → harness
(`get_page` reply).

## Cleanup

- Delete the smoke brain and harness from their detail pages — this
  also exercises the destroy flow.
- `docker ps` should drop back to zero `gbrain-*` containers.

## When it doesn't work

| Symptom | Where to look |
|---------|---------------|
| Attach button errors with `:no_machine` | Harness still provisioning. Wait for the green Running pill. |
| Attach succeeds but `openclaw mcp list` doesn't show the entry | Image is older than the openclaw bin path expects. Rebuild `mix gbrain.runtime.build openclaw`. |
| Agent says "I don't have access to a brain" | The MCP server didn't connect. Tail the harness logs (`docker logs -f gbrain-h<M>`) for `failed to start server` lines. Most common cause is the brain runtime image is missing the SSE patch — rebuild `mix gbrain.runtime.build gbrain`. |
| Brain side never sees the call | Add an entry to `docs/brain-failure-modes.md` and tail the activity bus (`mix gbrain.brain.tail BRAIN=<id>`) while reproducing. |
| Connected badge never lights up | LiveView PubSub subscribe didn't run — usually means the LiveView never reached `connected?(socket) = true`. Check the browser console for socket errors. |

Each row of that table is a known shape with a fix. Anything that
doesn't match goes into `docs/brain-failure-modes.md` before closing
the work.

## What this proves

- The proxy plug's legacy SSE pass-through (the path `GET /sse` +
  `POST /messages` + sessionId rewriting) actually carries MCP
  traffic from a third-party agent into a hosted brain.
- The `attach_mcp_server` context function correctly wires a harness's
  openclaw without manual `docker exec`.
- The Connections page's live "Connected" badge fires from PubSub
  when a session opens and clears when it closes.

That's the customer story: **bring an agent, point it at a brain,
move data**. Tonight that's clickable end-to-end in dev.
