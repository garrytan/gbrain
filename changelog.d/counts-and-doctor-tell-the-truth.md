**Counts over MCP say which sources they cover, and `gbrain doctor` keeps every check it finished in time.**

### Fixed
- `get_stats`, `get_health` and `get_brain_identity` counted one source for a connection whose searches reached several, without saying so. They now count the sources that connection reads by default and name them in `counted_sources`. `gbrain stats` and `gbrain health` print the same list when they cover less than the whole brain. A token that is limited to one source still gets that source's counts, and now sees that it is one. Reported by @marksy2000.
- `sources_list` and `sources_status` over MCP show every source the connection may name in a read. Before, they left out federated sources that `source_id` would open. A source it may not read is still never named or counted.
- When a group of `gbrain doctor` checks ran out of time, checks in that group that had already finished were reported as unknown too. Doctor now keeps their results and marks only the unfinished ones unknown. Reported by @mmakunas.

<!-- behavior-change: counts_name_their_sources_14949 -->
