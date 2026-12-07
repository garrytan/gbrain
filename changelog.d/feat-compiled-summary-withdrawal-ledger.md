**Track compiled summaries against forgotten and purged facts in an owner-local ledger, warn immediately on local withdrawals, alert on confirmed disk leaks in doctor, and clear the OpenClaw profile cache immediately.**

<!-- behavior-change: compiled_summary_withdrawal_ledger_gst5458 -->

### Fixed
- Track every compiled summary file written by `gbrain compile-context` (core and non-core) in the owner-local `0600` ledger at `~/.gbrain/compiled-core.json` using a canonical withdrawal and purge digest (`withdrawal_fp`) computed inside a read-only snapshot transaction while keeping compiled file headers byte-identical for `--check`.
- Warn local CLI and local MCP callers immediately after `gbrain forget` and `gbrain forget --purge` commit a world withdrawal or purge when tracked compiled summary files may still carry the claim (`stale_compiled_views` in JSON and capped stderr warnings in human mode), while withholding all local paths and counts from remote callers and never overwriting project files automatically.
- Add two-stage `gbrain doctor` checks separating confirmed on-disk withdrawn or purged fact leaks as P0 check `compiled_context_withdrawal_stale` (without echoing withdrawn claim text) from routine `compiled_context_withdrawal_hygiene` warnings for legacy pre-upgrade records, unconfirmed drift, corrupt ledgers, symlinks, oversized files, damaged markers, and unsupported engines.
- Close the 60-second stale profile cache window in `openclaw-core.ts` by upgrading `coreTrustIdentity` to include the world withdrawal and purge digest on every read, rejecting legacy v1 identities and failing closed on SQL errors.
- Enforce `excludePrivate: true` on the second page read in `compile-view.ts`, pass only sanitized visible synopses to relationship-note rendering to prevent private-text side channels, include `fact_purges` in `listCorePages` overlays, and keep `compile-context --target hermes --check` strictly read-only.
