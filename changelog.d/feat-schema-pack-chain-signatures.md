**Schema packs can declare typed-chain signatures and precision-reviewed question phrases so custom relationships participate in explicit and natural-language multi-hop graph traversal.**

### Added
- `link_types[].chain` declares subject/object page-type signatures for pack-specific relationships, making them valid `traverse_graph` hops with correct orientation.
- Optional `chain.question` phrases extend the deterministic multi-hop planner without changing extraction; schema lint validates chain endpoint types.

<!-- behavior-change: schema_pack_chain_signatures -->
