---
bump: patch
---

**Exclude generated behavior-change prose from the legacy singleton connection guard.**

### Fixed

- Excluded `src/core/behavior-changes.generated.ts` from `scripts/check-no-legacy-getconnection.sh` because it is strictly static release-notice data verified by `scripts/build-behavior-changes.ts --check`, preventing prose mentioning `db.connect()` or `db.getConnection()` from failing release checks.
- Added unit and guard self-test regression coverage confirming `src/core/behavior-changes.generated.ts` prose passes while non-generated `src/core/` and `src/commands/` singleton calls still fail.
