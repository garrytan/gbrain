---
important: security
---
**Remove hardcoded personal references from the integration recipe test and block non-synthetic US phone numbers in tests and recipes.**

### Fixed
- Replaced hardcoded personal phone digits and private environment identifiers in `test/integrations.test.ts` with a structural phone-number detector and optional `GBRAIN_PRIVACY_EXTRA_TERMS` support.
- Added a regression guard in `scripts/check-privacy.sh` that rejects hardcoded non-synthetic US phone numbers across tracked test and recipe files (including JSONL and NDJSON fixtures) and inspects staged Git index blobs in `--staged` mode.
- Removed `test/integrations.test.ts` from the privacy allowlists in `scripts/check-privacy.sh` and `scripts/check-test-real-names.sh`.
