**Reading a big brain is faster: searches between two dates, the list of pages nobody links to, and reads that hide private pages.**

### Fixed

- `find_orphans` from an MCP client takes about 0.3 seconds on a brain of 5,000 linked pages. It compared every page with every link for the sake of the private-page rule and took 38 seconds, during which a PGLite server answered nobody. The pages it lists are the same. (#13166)
- On a Postgres with JIT on, the default, remote reads that hide private pages (`traverse_graph`, `list_link_sources`, `find_pages`, `list_pages`, `get_recent_salience`, `find_anomalies` and others) no longer wait for the server to compile the query on every call. (#13166)
- On Postgres, a search with `since` or `until` that keeps up to 10,000 pages looks common words up in those pages. It used to follow such a word through the whole brain. On 780,000 made-up pages, a question of eight words within one month goes from about 6 seconds to 0.8, and a search of one small source within a week from 4.7 to 0.5. The results are the same.
