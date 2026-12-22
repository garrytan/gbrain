**Update Hono to 4.13.26, which fixes a low-severity advisory in its AWS Lambda adapters.**

### Changed
- The `hono` override moves from `^4.13.16` to `^4.13.26` (GHSA-fchq-xxfc-3c5m). Hono comes in through the MCP SDK's HTTP transport. GBrain doesn't use the affected AWS Lambda adapters.
