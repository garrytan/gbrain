**Reading a big brain is faster: searches between two dates, the list of pages nobody links to, and reads that hide private pages.**

### Fixed

- `find_orphans` from an MCP client takes about 0.3 seconds on a brain of 5,000 linked pages. It compared every page with every link for the sake of the private-page rule and took 38 seconds, during which a PGLite server answered nobody. The pages it lists are the same. (#13166)
- On a Postgres with JIT on, the default, remote reads that hide private pages (`traverse_graph`, `list_link_sources`, `find_pages`, `list_pages`, `get_recent_salience`, `find_anomalies` and others) no longer wait for the server to compile the query on every call. (#13166)
- A search with `since` or `until` that keeps up to 10,000 pages looks its words up in those pages. A common word used to be followed through every page of the brain that holds it. On 780,000 made-up pages on Postgres, a search within one week goes from 1.7 to 0.1 seconds, and eight words within a month from 2.6 to 0.2 seconds. The results are the same.
