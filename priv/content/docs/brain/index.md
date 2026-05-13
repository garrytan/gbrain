---
title: Brain
subtitle: A private knowledge layer for your agents
updated_at: 2026-05-11
---

A **brain** is a private knowledge layer for your agents. Markdown
pages with cross-links, full-text search, and vector embeddings —
exposed to any agent that speaks the
[Model Context Protocol (MCP)](https://modelcontextprotocol.io).

You provision a brain on gbrain.io, mint a connection token, paste
the config into your agent, and the agent gains a set of tools for
reading and writing notes. The brain persists across sessions and is
shared across every agent you connect to it.

## What you get

- **Pages** — markdown notes with optional YAML frontmatter,
  organized into directories you choose (`people/`, `companies/`,
  `meetings/`, your own taxonomy).
- **Hybrid search** — full-text + vector embeddings on every page,
  so an agent can find a note by content even if the wording differs.
- **Cross-links** — `[[wikilinks]]` and frontmatter-declared
  references resolve into a navigable graph.
- **Tags + timeline** — page metadata that makes filtering
  ("everything tagged `#q2`") and date queries easy from an agent.
- **MCP tool surface** — `put_page`, `get_page`, `search`,
  `list_pages`, `add_tag`, `think`, and more — discovered
  automatically by every connected agent.

## Where to next

- **[Setup](/docs/brain/setup)** — provision a brain, mint your
  first connection token.
- **[Connect an agent](/docs/brain/connect)** — copy-paste configs
  for Claude Desktop, Claude Code, ChatGPT, Cursor, openclaw, and
  custom clients.
- **[Tools](/docs/brain/tools)** — reference for the MCP tools your
  brain exposes, with example prompts.
- **[Openclaw](/docs/brain/openclaw)** — deeper dive on the openclaw
  integration path (the legacy-SSE side).
