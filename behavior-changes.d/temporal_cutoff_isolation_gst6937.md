---
kind: fix
---
Point-in-time query and search calls using --until now isolate post-cutoff pages, supersession downranking and metadata, backlinks, adjacency boosts, exact lookups, aliases, relational recall, redirect collapse, filter hints, and saved facts at the requested cutoff across PGLite and PostgreSQL. The search command and MCP tool now accept --since and --until with the same cutoff isolation and cursor binding as query.
