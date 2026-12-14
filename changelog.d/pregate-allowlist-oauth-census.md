**The pre-merge secret check no longer reads one SQL census line about OAuth credentials as a leaked key.**

### Changed
- `.gstack/pregate.json` gets one exact-match secret allowlist entry for the `expireAllOauthCredentials` line of the SQL census golden (`test/fixtures/goldens/sql-text/_classification.json`). The line names the engine-sql file family that holds that member's SQL, in the same form as the existing part5 `access-credentials` and `access-tokens` entries. The entry has no wildcards and covers only that file and that text. `test/pregate-allowlist-cache-keys.test.ts` pins the entry and checks that a credential cannot be appended to or substituted into the line. No runtime behavior changes.
