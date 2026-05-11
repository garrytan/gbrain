---
title: Tools
subtitle: MCP tools your brain exposes, with example prompts
updated_at: 2026-05-11
---

Once connected, an MCP-aware agent (Claude Desktop, Cursor, a custom
claw) discovers the brain's tools automatically. Ask the agent *"what
tools do you have from my brain?"* in any conversation to see the
live list.

## Pages

| Tool | What it does | Example prompt |
|---|---|---|
| `put_page` | Write or update a page (markdown with optional YAML frontmatter) | "Save a note titled 'Q2 planning' with these bullets…" |
| `get_page` | Read one page by slug | "What's in my q2-planning note?" |
| `list_pages` | List pages, optionally filtered by directory | "What pages do I have under `people/`?" |
| `delete_page` | Soft-delete with a 72h undo window | "Delete the q2-planning note" |
| `restore_page` | Undo a soft-delete within the window | "Restore the q2-planning note" |
| `purge_deleted_pages` | Permanently remove soft-deleted pages | "Empty the trash on my brain" |

## Search

| Tool | What it does | Example prompt |
|---|---|---|
| `search` | Hybrid full-text + vector search across page bodies | "Search my brain for 'pricing'" |
| `query` | Structured query — filter by tag, date, link, type | "Find pages tagged #priority added this week" |
| `think` | Multi-page synthesis using the brain's content | "What do my notes say about the Q2 plan?" |

## Tags

| Tool | What it does | Example prompt |
|---|---|---|
| `add_tag` | Attach a tag to a page | "Tag q2-planning as #priority" |
| `remove_tag` | Detach a tag from a page | "Remove the #priority tag from q2-planning" |
| `get_tags` | List tags on a page | "What tags does q2-planning have?" |

## Cross-links

| Tool | What it does | Example prompt |
|---|---|---|
| `add_link` | Create a typed link between two pages | "Link q2-planning to the meeting-prep note" |
| `remove_link` | Remove a link | "Unlink q2-planning from meeting-prep" |

## Tasks

| Tool | What it does | Example prompt |
|---|---|---|
| `takes_list` | List takes/tasks on a page | "What tasks does q2-planning have?" |
| `takes_search` | Search across tasks | "Find tasks tagged #blocked" |

## Less-used tools

The brain exposes more tools beyond this list — health probes,
internal administrative operations, etc. The agent discovers them
all on connect. We document the ones you'd actually ask an agent to
use; the rest are there for the agent to call as it works through a
task.

## Pages live under directories

Every slug is `directory/name` or `directory/sub/name`:

- `people/jane-doe`
- `companies/acme-inc`
- `meetings/2026-q2-review`
- `inbox/dropped-file-from-yesterday` *(uploads land here by default)*
- `concepts/runway`
- `ideas/sf-civic-data-pipeline`

You don't have to use upstream's directory conventions — pick what
makes sense for your work. The brain treats directories as
metadata; everything is searchable regardless of where it lives.

When uploading files via the **Notes** page, they auto-route to
`inbox/`. From there, an agent (or you) can re-slug them into the
right directory by asking the agent *"move 'inbox/foo' to
'meetings/foo'"*.

## When something doesn't work

The brain's MCP server isn't perfect. If a tool call fails:

1. Check the **Status** indicator on the brain's page — if it's
   anything other than "Running," wait for it to recover.
2. Restart Claude Desktop (a stale MCP connection sometimes needs a
   reset).
3. Verify the connection token isn't revoked (Connections page
   shows revoked rows).

For deeper failures, contact support — we log every MCP call on the
mothership side and can usually tell you what happened.
