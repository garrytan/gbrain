**Hardened `gbrain creds set`, secret-free `gbrain creds status --json`, and additive redacted vault metadata.**
<!-- public-surface: no-behavior-change: additive creds set and status subcommands listed in top-level help -->

### Added
- Added `mutating` and `offline_capable` metadata fields on `CredentialMetaFields` and exposed `grant_generation`, `mutating`, `offline_capable`, and `label` in redacted `CredentialMeta` via `redactEntry()` with zero database migrations.
- Added fail-closed `gbrain creds set` supporting exact XOR `--from-env <VAR>` or piped `--stdin`, rejecting positional secrets, interactive TTY stdin, and unset, blank, or multi-line values with exit code 2 and typed per-code error URLs, requiring `--replace` for overwrites through `commitGrant()` compare-and-swap, and scrubbing unexpected `creds_internal` failures and `0600` trace logs.
- Added secret-free `gbrain creds status [--provider <p> | --ids <csv>] [--json]` reporting `authoritative`, `checked_at`, and per-credential `readiness` (`ready`, `expired`, or `missing`).
- Documented the vault CLI and error codes in `docs/guides/credential-vault.md`.
