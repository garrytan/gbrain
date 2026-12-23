**Remote reads no longer freeze a PGLite server or wait for Postgres to compile them.**

### Fixed

- `find_orphans` from an MCP client takes about 0.3 seconds on a brain of 5,000 linked pages. It compared every page with every link for the sake of the private-page rule and took 38 seconds, during which a PGLite server answered nobody. The pages it lists are the same. (#13166)
- On a Postgres with JIT on, the default, remote reads that hide private pages (`traverse_graph`, `list_link_sources`, `find_pages`, `list_pages`, `get_recent_salience`, `find_anomalies` and others) no longer wait for the server to compile the query on every call. (#13166)
