**Remove an always-skipped registry test without changing runtime behavior.**

### For contributors
- Remove the disabled localhost registry search and info test and its empty group from `test/e2e/skillpack-third-party.test.ts`.
- Registry-client fetch and search coverage remains in `test/skillpack-registry-client.test.ts` through injected `fetchImpl` and `searchPacks`. CLI subprocess search and info against a live localhost registry have no replacement test in this change.
