---
title: Setup
subtitle: Provision a brain, mint a connection, wire it into Claude Desktop
updated_at: 2026-05-11
---

This page walks through connecting a brain to **Claude Desktop**. The
same pattern applies to any MCP-aware client (Cursor, custom claws,
MCP-enabled coding tools).

## 1. Provision a brain

1. Sign in at [gbrain.io](https://gbrain.io).
2. From your org dashboard, click **+ New brain**, pick a plan, and
   complete checkout.
3. Wait for the **Running** badge to appear (typically a few minutes
   for first provision).

You don't need to install anything locally. The brain runs in our
hosted environment.

## 2. Mint a connection

Each agent gets its own connection token. Tokens are scoped to one
brain and can be revoked individually without affecting the others.

1. Open your brain and click **Connections**.
2. Click **New connection**. Name it after the agent + machine that
   will use it — e.g. `Claude Desktop · MacBook`.
3. You'll land on a one-time page showing:
   - The **bearer token** (`gbi_m_…`) — **copy it now**, we never
     show it again.
   - The **MCP endpoint URL** (`https://gbrain.io/brains/<id>/mcp`).
   - A ready-to-paste **Claude Desktop config snippet**.
   - A **Save credentials** button — use your password manager.

If you lose the token, revoke the connection and create a new one.

## 3. Wire it into Claude Desktop

Edit `~/Library/Application Support/Claude/claude_desktop_config.json`
(create it if it doesn't exist) and add the snippet from step 2 under
`mcpServers`:

```json
{
  "mcpServers": {
    "my-brain": {
      "url": "https://gbrain.io/brains/<id>/mcp",
      "headers": {
        "Authorization": "Bearer gbi_m_..."
      }
    }
  }
}
```

Quit and re-open Claude Desktop. Start a new conversation. Click the
🔌 / "Connected apps" icon in the composer — your brain should
appear as a connected MCP server with a tool count.

## 4. Try it

Ask Claude:

> *"Save a note titled 'first test' to my brain with the content
> 'this is working'."*

Then refresh your brain's **Notes** page on gbrain.io — the new
page is there.

## 5. Connect more than one agent

You can connect more than one agent to the same brain. Mint a new
connection for each — they share the same pages, so a note written
by one client is immediately searchable from another.

This is the intended use case: a researcher's brain might have
Claude Desktop for chat, an editor for inline writing, and a
scheduled crawler that ingests source material overnight.

## 6. Upload existing notes

Drag and drop markdown files onto the brain's **Notes** page to seed
it with existing content. Files land in the brain's `inbox/`
directory; an agent (or a manual triage step) can sort them from
there.

## How the brain works

The brain runs an instance of
[gbrain](https://github.com/garrytan/gbrain) backed by Postgres +
pgvector. Every page you write is chunked, embedded, and indexed for
hybrid search.

All MCP traffic is proxied by the mothership — agents talk to
`gbrain.io/brains/<id>/mcp`, we validate the bearer token and
forward to the brain runtime. The brain's internal credentials never
leave its container.

Inference (chat + embeddings) for the brain's internal operations
runs through our inference proxy so the real provider API keys also
never reach the brain runtime. You're charged for inference usage at
our published rates.

## Revoking access

If a token is leaked, lost, or the agent that holds it is
decommissioned: open **Connections** for the brain, click the
**Revoke** button on the row, and confirm. Subsequent calls from
that token will be rejected with HTTP 401. Other connections to the
same brain are unaffected.

## Next

See **[Tools](/docs/brain/tools)** for the full set of MCP tools
your brain exposes and example prompts for each.
