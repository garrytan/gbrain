**Schema packs can declare typed-chain signatures and precision-reviewed question phrases so custom relationships participate in explicit and natural-language multi-hop graph traversal.**

### Added
- `link_types[].chain` declares subject/object page-type signatures for pack-specific relationships, making them valid `traverse_graph` hops with correct orientation.
- Optional `chain.question` phrases extend the deterministic multi-hop planner without changing extraction; schema lint validates chain endpoint types.
- Explicit and planned chains resolve the effective pack per selected source, and custom frontmatter edges orient by their declared subject/object types even when written from the object page.
- Pack endpoint types can name the answer head or seed the chain anchor; schema mutations validate chain endpoints against inherited types without caching uncommitted pack bytes.

<!-- behavior-change: schema_pack_chain_signatures -->
