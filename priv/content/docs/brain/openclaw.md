---
title: Openclaw
subtitle: Connect your openclaw harness to a hosted brain
updated_at: 2026-05-12
---

> **Status — bridge required.** Openclaw's built-in MCP client uses
> the legacy SSE transport (which expects the server to open an SSE
> stream on `GET`). gbrain.io's brain MCP endpoint speaks the newer
> Streamable HTTP transport (POST-only) — works perfectly with Claude
> Desktop, ChatGPT, and other Streamable-HTTP clients, but not with
> openclaw's stock client. To bridge the gap we ship a tiny
> stdio-to-HTTPS adapter that openclaw runs as a local subprocess.
> Recipe below.

## The recipe (once the bridge ships)

Inside your openclaw runtime:

```bash
openclaw mcp set my-brain '{
  "command": "gbrain-mcp-bridge",
  "args": [
    "--url",   "https://gbrain.io/brains/<your-brain-id>/mcp",
    "--token", "gb_ext_..."
  ]
}'
```

Get the **URL** and **token** from the brain's [Connections page](setup).

Verify:

```bash
openclaw mcp list
# my-brain

openclaw agent --message 'Save a note titled "first openclaw test" to my brain.'
```

Open your brain's Notes page in gbrain.io — the new note should be there.

## What the bridge does

The bridge is a small stdio process the openclaw runtime spawns when
it needs to talk to your brain:

```
┌──────────┐  JSON-RPC over stdio   ┌──────────────────┐  HTTPS POST   ┌─────────────┐
│ openclaw ├───────────────────────►│ gbrain-mcp-bridge├──────────────►│  gbrain.io  │
└──────────┘                        └──────────────────┘               └─────────────┘
```

- openclaw thinks it's talking to a normal stdio MCP server.
- The bridge forwards each request as a single HTTPS POST against
  `https://gbrain.io/brains/N/mcp` with your bearer token.
- The brain's response comes back through the bridge to openclaw.

No state lives in the bridge — every request is independent. The
bearer token is held only in the bridge process's argv (or a config
file you reference); it never reaches the openclaw config itself.

## Why isn't openclaw's HTTP MCP enough?

The Model Context Protocol defines two HTTP transports:

- **Streamable HTTP** (newer, recommended) — one endpoint, accepts
  `POST` with JSON-RPC, replies with either JSON or an SSE stream.
- **Legacy SSE** (older) — two endpoints: client opens an SSE stream
  via `GET`, then `POST`s requests to a second URL the stream emits.

gbrain.io's brain endpoint implements Streamable HTTP. Openclaw's
current built-in client implements legacy SSE. So when openclaw is
configured with `{"url": "...", "headers": {...}}`, it sends a `GET`
expecting an SSE stream, our proxy returns 404, and openclaw fails
silently — the agent thinks the connection succeeded with zero
tools, and tends to hallucinate a tool surface rather than fail
cleanly.

A stdio bridge sidesteps the transport mismatch entirely.

## What if I run my own openclaw outside a gbrain.io harness?

The same bridge works. Install `gbrain-mcp-bridge` on the machine
your openclaw runs on, point `openclaw mcp set` at the bridge with
the right `--url` and `--token`, restart openclaw. Distribution path
TBD — for now, copy the binary out of our runtime image, or build
from source.

## Status of the bridge

- **Implementation**: pending. A focused commit will ship
  `gbrain-mcp-bridge` as a small TypeScript/Bun binary installed
  into the openclaw runtime image and (eventually) published as a
  standalone npm package + Homebrew tap.
- **Why "pending":** the smoke test that validated the wire surfaced
  the transport mismatch — we know exactly what to build. We're
  shipping it as its own commit so the wire-validation findings can
  land first.

This page will be updated with the working `openclaw mcp set` invocation
once the bridge is installable.

## Alternative agents that work today

If you just need *any* agent talking to gbrain.io and don't need
openclaw specifically, these work right now (no bridge needed):

- **Claude Desktop** — Streamable HTTP client built in. See
  [Setup](setup).
- **MCP-aware coding tools** that use the official MCP SDK's
  `StreamableHTTPClientTransport`.
- Any HTTP client that can POST JSON-RPC 2.0 with a Bearer header
  — see [Tools](tools) for the wire-level shape.
