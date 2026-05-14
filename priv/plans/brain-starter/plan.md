---
name: Brain — Starter
description: A hosted brain your team can write into. Plug in any agent over MCP — Claude Desktop, ChatGPT, your own claw — and we keep the markdown, the search, and the backups.

stripe:
  lookup_key: plan_brain_starter_1000
  price_cents: 1000

docker:
  image: registry.fly.io/gbrain-runtime-gbrain:ca51df4e96092c0e2f4750debd6635284e8b88a7

fly:
  size: shared-cpu-1x
  memory_mb: 1024
  volume_gb: 5
---

# A brain you can plug your agents into

A hosted gbrain instance — markdown notes, hybrid search, MCP server.
Connect Claude Desktop, ChatGPT, or your own agent over MCP and start
writing into a brain your whole team shares.

Runs on a 1 GB machine with a 5 GB volume — comfortable for tens of
thousands of pages. Daily volume snapshots; markdown is yours and
exportable any time.
