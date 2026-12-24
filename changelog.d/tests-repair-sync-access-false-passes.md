**The tests for sync and access tokens now fail when those parts break.**

### For contributors
- 13 test files about sync, access tokens, skillpacks and the doctor's progress lines had a check that stayed green while the code behind it was broken, or one that never ran that code. The checks now fail on that break, or are gone where another test already catches it.
- A revoked access token is now tested against the check that `serve --http` uses.
- Two managed-sync files that need PostgreSQL now show as skipped without it instead of passed.
- `skillpack` installs with `--no-cache` still return the old cached copy. A test marked as a known failure now shows it.
