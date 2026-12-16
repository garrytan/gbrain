**Thin-client `gbrain init --help` and setup guides now explain how to configure `GBRAIN_REMOTE_CLIENT_SECRET` without passing the secret in command-line arguments.**

### Fixed
- Updated `gbrain init --help` to list all four thin-client environment variables (`GBRAIN_REMOTE_ISSUER_URL`, `GBRAIN_REMOTE_MCP_URL`, `GBRAIN_REMOTE_CLIENT_ID`, and `GBRAIN_REMOTE_CLIENT_SECRET`), replace the `--oauth-client-secret` CLI example with the environment-backed form, and state that `init --mcp-only` neither writes an env-sourced secret to `config.json` nor creates `~/.gbrain/.env` (Refs #11538, contributed by @exGeni).
- Updated `docs/architecture/topologies.md`, `docs/INSTALL.md`, `docs/mcp/OPENCLAW.md`, `docs/integrations/qm-harness.md`, and `docs/tutorials/company-brain.md` to document using `GBRAIN_REMOTE_CLIENT_SECRET` in `chmod 600 ~/.gbrain/.env` (plain `KEY=VALUE` lines without `export`) or the process environment, along with the exact persistence limits and precedence rules.
