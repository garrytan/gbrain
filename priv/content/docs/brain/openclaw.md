---
title: Openclaw
subtitle: Connect your openclaw harness to a hosted brain
updated_at: 2026-05-12
---

Openclaw uses the **legacy SSE** MCP transport (one endpoint opens an
SSE stream on `GET`, a second receives JSON-RPC frames on `POST`).
Your hosted brain speaks both transports — Streamable HTTP for newer
clients like Claude Desktop, and legacy SSE for openclaw — so you
plug it in directly. No local bridge, no extra processes.

## The recipe

Mint a token on your brain's [Connections page](setup), copy the
**SSE endpoint** and the **Bearer token**, then inside your openclaw
runtime:

```bash
openclaw mcp set my-brain '{
  "url": "https://gbrain.io/brains/<your-brain-id>/sse",
  "headers": {
    "Authorization": "Bearer gb_ext_..."
  }
}'
```

The Connections page renders this snippet for you with your brain id
and token already filled in — copy it, paste, done.

Verify:

```bash
openclaw mcp list
# my-brain

openclaw agent --message 'Save a note titled "first openclaw test" to my brain.'
```

Open your brain's Notes page in gbrain.io — the new note should be
there, and the Connections page shows a live **Connected** badge next
to this connection while openclaw's session is open.

## How the wire actually flows

```
┌──────────┐   GET /brains/N/sse        ┌──────────┐   GET /sse     ┌────────┐
│ openclaw │ ────── opens stream ────►  │ gbrain.io│ ────────────►  │ brain  │
│  client  │                            │  proxy   │                │ (your  │
│          │   POST /brains/N/messages  │          │   POST /msgs   │  data) │
│          │ ──── JSON-RPC frame ────►  │          │ ────────────►  │        │
└──────────┘                            └──────────┘                └────────┘
```

The proxy at gbrain.io rewrites the SSE `endpoint` event so openclaw
POSTs back through the proxy (not directly to your brain) and binds
each session to the bearer token that opened it. Subsequent POSTs
without the matching token are rejected before they reach your
brain.

## Switching the connection on or off

The Connections page has Disable / Enable / Revoke per row:

- **Disable** is reversible. Use it to pause an agent without
  invalidating its config — flip Enable and the same token works
  again.
- **Revoke** is permanent. The token is gone; you mint a new one
  and update the agent's config.

## Why isn't a stdio bridge needed anymore?

Earlier docs described a `gbrain-mcp-bridge` subprocess. That was a
workaround for a brain endpoint that only spoke Streamable HTTP. The
brain now speaks both transports through the proxy, so any MCP
client — old SSE or new Streamable HTTP — plugs in without a local
adapter. If you have an even older client that only speaks stdio (no
HTTP at all), the bridge pattern still applies; reach out and we'll
ship one.

## Run your own openclaw outside a gbrain.io harness

The same recipe works. Point `openclaw mcp set` at the SSE endpoint
with the right `--url` and `--token`, restart openclaw. There's
nothing gbrain.io-specific in the connection.

## Other agents

If you're not on openclaw, these also work today:

- **Claude Desktop** — uses Streamable HTTP. The Connections page
  shows the right URL + config block in [Setup](setup).
- **ChatGPT** and other Streamable-HTTP clients — same.
- Any HTTP client that can POST JSON-RPC 2.0 with a Bearer header
  — see [Tools](tools) for the wire-level shape.
