---
kind: fix
---
Point-in-time query and search calls using --until now isolate post-cutoff pages, supersession downranking and metadata, backlinks, adjacency boosts, exact lookups, aliases, relational result rows, redirect collapse, filter hints, retrieval feedback weights, and saved facts (including post-cutoff provenance pages) at the requested cutoff across PGLite and PostgreSQL. The search command and MCP tool now accept --since and --until with the same cutoff isolation as query and bind keyword pagination cursors to the requested date window.
