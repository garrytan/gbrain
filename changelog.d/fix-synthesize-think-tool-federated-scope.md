**`synthesize` and the `think` tool read the federated sources of an unqualified call, as `search` and the `think` CLI do.**

### Fixed
- A connection with no source grant (stdio MCP, `gbrain call`) searches its resolved source plus the federated ones, and the `think` CLI gathers them too; the `synthesize` verb and the `think` tool gathered the resolved source only, so a page of a federated source never reached the answer and a citation of it read `CITATION_NOT_IN_GATHER`. Both now use the scope `search` uses; a grant keeps its own sources.
