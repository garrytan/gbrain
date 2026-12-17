<!-- public-surface: no-behavior-change: additive core experience library modules and two error codes (experience_shard_corrupt, storage_not_private); no CLI, MCP, database, or runtime capture behavior changed -->
**Added the core local experience schema, private vault storage, leaf-level redaction, and brain-read tool detection libraries (Part 1a of 3 for GST-5807).**

### Added
- Added the portable `ObservableExperienceEventV1` schema and strict 4-digit UTC timestamp canonicalization (`0001..9999`) with prompt-injection neutralization and non-executable envelope validation in `src/core/experience/schema.ts` (GST-5807).
- Added private local vault storage, independent `0600` `.vault-hmac.key` custody via `O_NOFOLLOW`, streaming zstd decompression-bomb guards (64 MiB and 100-to-1 ratio cap with RFC 8878 raw-frame fallback), content-addressed `<sha24>` digest and `source_id`/`harness` checks, reserved folder guards, and validated capture cursors in `src/core/experience/vault.ts`.
- Added leaf-level secret redaction with shared sensitive-key matching (`src/core/sensitive-keys.ts`), isolated per-call `EchoDictionary` scanning, bounded linear `URL_USERINFO_RE`, keyed hashing of raw `anchor` and non-literal `stream` identifiers, and per-event quarantine in `src/core/experience/redact.ts`.
- Added mechanical GBrain read-tool and secret-reveal detection derived from `OPERATION_MANIFEST` with argv-array shell wrapper parsing in `src/core/experience/brain-read-tools.ts`.
