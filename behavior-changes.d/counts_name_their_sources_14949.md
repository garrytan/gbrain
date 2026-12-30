---
kind: fix
---
Over MCP, get_stats, get_health and get_brain_identity now count every source the connection reads by default and name them in counted_sources. A connection without a source grant used to get the counts of one source, so its numbers can go up although nothing was added. sources_list also lists the federated sources such a connection may name in a read. Nobody can read more than before.
