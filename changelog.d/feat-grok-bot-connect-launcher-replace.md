**Hardened thin-client launcher relative-path isolation, added safe `gbrain connect --replace` with pre-overwrite verification and atomic rollback, gated thin-CLI installs on bounded launcher `whoami`, and added `whoami_capabilities` to remote doctor.**

### Added
- Exported `GBRAIN_CALLER_CWD` from thin-client launchers before `cd <root>` so hostile caller `.env` files stay quarantined while relative CLI paths (`put --file`, `append --file`, `capture --file`, `publish`, `check-backlinks`, and `connect --credentials-file`) resolve through `src/core/caller-path.ts`.
- Added `gbrain connect ... --install --replace` (plus `--no-verify` and `--timeout-ms`) for thin-CLI adapters (`grok-bot`, `openclaw`, `muse`) with owned-file SHA-256 verification, isolated staged candidate verification before modifying live config or token caches, atomic rollback on write failure, connection-namespaced `$GBRAIN_HOME/.gbrain/recall-cursors/` and lock-verified `shared-skills/` cleanup with crash-safe recovery, and host revocation guidance for the replaced client.
- Added bounded post-install launcher verification via `<root>/bin/gbrain whoami --json` on thin-CLI `gbrain connect --install` runs without failing installation on corpus hygiene checks such as `orphan_ratio`.
- Added the `whoami_capabilities` check to `src/core/doctor-remote.ts` to verify remote transport, surface `requester_scope_required` or empty `read_sources`, and report `available_operations` count without failing read-only grants or leaking credentials.

### Changed
- Updated `src/core/recall-cursor-state.ts` comments, `src/commands/config.ts` file-plane source output, `docs/guides/grok-bot.md`, and `docs/guides/hosted-harness-access.md` to reflect `$GBRAIN_HOME/.gbrain` state isolation, separate CLI runtime and `--root` paths, HTTPS endpoint requirements, and `--replace` rotation.
