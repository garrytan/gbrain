**Unify `AGENTS.md`, `CLAUDE.md`, and `INSTALL_FOR_AGENTS.md` into a short canonical agent contract and align `llms.txt` with the `stable` channel and current README positioning.**

### Changed
- Trimmed `AGENTS.md` (30.8 KB to 14.2 KB), `CLAUDE.md` (34.8 KB to 12.2 KB), and `INSTALL_FOR_AGENTS.md` (63.2 KB to 18.5 KB) into one canonical agent contract with contributor deltas in `CLAUDE.md` and detailed runbooks loaded on demand from `docs/`, cutting combined agent-doc size from 128.7 KB (1,891 lines) to 44.9 KB (455 lines) and shrinking `llms-full.txt` from 486.8 KB to 403.1 KB.
- Aligned the hosted `gbrain.io` setup instructions in `AGENTS.md` and `INSTALL_FOR_AGENTS.md` with `README.md` (`https://gbrain.io/mcp` HTTPS MCP plus optional `gbrain setup <harness> --instructions-only`) and removed the undocumented TerminalWire CLI steps.
- Updated `scripts/llms-config.ts` to default raw documentation URLs to `INSTALL_RAW_BASE` (`stable` instead of `master`) and match current keyless-first Markdown memory and `0.x` / `#stable` positioning, then regenerated `llms.txt` and `llms-full.txt`.
- Ratcheted `GBRAIN_CLAUDE_MD_MAX_BYTES` in `scripts/check-key-files-current-state.sh` from 35,000 to 20,000 bytes and added regression tests in `test/build-llms.test.ts` covering `stable` raw URLs, README positioning, hosted setup parity, and agent-doc size budgets.
