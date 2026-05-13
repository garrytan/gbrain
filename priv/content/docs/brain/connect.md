---
title: Connect an agent
subtitle: Wire a brain into Claude Desktop, Claude Code, ChatGPT, Cursor, openclaw, or anything else that speaks MCP
updated_at: 2026-05-13
---

A brain exposes itself over [MCP](https://modelcontextprotocol.io) on
two transports:

| Transport | Endpoint | What uses it |
|---|---|---|
| **Streamable HTTP** | `https://gbrain.io/brains/<id>/mcp` | Claude Desktop, Claude Code, ChatGPT, Cursor, anything modern |
| **Legacy SSE** | `https://gbrain.io/brains/<id>/sse` | openclaw, anything pinned to the older SSE transport |

Pick the right transport for your client below. The auth header is
identical on both:

```
Authorization: Bearer <your-connection-token>
```

If you don't have a token yet, [provision a brain and mint
one](/docs/brain/setup) first.

## Claude Desktop

Edit `~/Library/Application Support/Claude/claude_desktop_config.json`
(on macOS) — or `%APPDATA%\Claude\claude_desktop_config.json` on
Windows — and add the brain under `mcpServers`:

```json
{
  "mcpServers": {
    "my-brain": {
      "url": "https://gbrain.io/brains/<id>/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

Quit and re-open Claude Desktop. Open a new conversation, click the
🔌 icon in the composer, and confirm the brain shows up with a tool
count.

## Claude Code

The CLI has a one-liner that writes the same config:

```bash
claude mcp add my-brain \
  --transport http \
  --url https://gbrain.io/brains/<id>/mcp \
  --header "Authorization: Bearer <your-token>"
```

Verify it's wired in:

```bash
claude mcp list
```

The next `claude` session will have your brain's tools available
(`put_page`, `search`, `get_page`, …).

## ChatGPT

ChatGPT supports MCP via **Custom Connectors** (Enterprise / Team /
Pro). Settings → Connectors → Add custom connector:

| Field | Value |
|---|---|
| Server URL | `https://gbrain.io/brains/<id>/mcp` |
| Authentication | Bearer token |
| Token | your connection token |

After saving, open a new ChatGPT conversation; the brain's tools
appear under the connector's name.

## Cursor

Cursor reads MCP servers from `~/.cursor/mcp.json` (global) or
`.cursor/mcp.json` in your project (workspace-scoped):

```json
{
  "mcpServers": {
    "my-brain": {
      "url": "https://gbrain.io/brains/<id>/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

Reload Cursor's MCP servers from the settings panel.

## openclaw

[openclaw](https://github.com/garrytan/openclaw) is on the legacy SSE
transport. Inside the openclaw runtime:

```bash
openclaw mcp set my-brain '{
  "url": "https://gbrain.io/brains/<id>/sse",
  "headers": { "Authorization": "Bearer <your-token>" }
}'
```

If your harness was provisioned through gbrain.io, the **Attach to
harness** button on the connection-created page does this for you —
the token never leaves the mothership.

## Custom / curl

If you're rolling your own client, the wire is just HTTP. Start with
the MCP handshake:

```bash
curl -X POST https://gbrain.io/brains/<id>/mcp \
  -H 'Authorization: Bearer <your-token>' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2024-11-05",
      "capabilities": {},
      "clientInfo": { "name": "my-client", "version": "0.1" }
    }
  }'
```

Then `tools/list` to discover what's available, and `tools/call` to
invoke. See the
[MCP spec](https://spec.modelcontextprotocol.io/specification/2024-11-05/)
for the full protocol.

## Multiple agents on the same brain

Mint one connection per agent. They share the same pages — a note
written by Claude Desktop is immediately searchable from Cursor.

Per-agent tokens make audit + revocation clean: rotate one
without affecting the others.

## Troubleshooting

- **`401 unauthorized` or "invalid or revoked token"** — the
  connection was revoked, or the token was copied with extra
  whitespace. Re-mint and try again.
- **`404 not_found`** — the URL has the wrong brain id, or the
  brain has been destroyed.
- **`502 bad_gateway`** — the brain runtime is unreachable.
  Check the brain's **Running** badge on gbrain.io. Provisioning
  takes a few minutes on first start.
- **Tool calls return `tool_error`** — the brain ran the tool but
  it failed (e.g. embeddings provider unavailable). The error
  message names the failing component; in most cases the operator
  needs to investigate.

## Next

- **[Tools](/docs/brain/tools)** — what every connected agent can do
  with your brain.
- **[Setup](/docs/brain/setup)** — provision a brain from scratch
  and mint your first connection.
