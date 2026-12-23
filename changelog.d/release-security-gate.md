---
bump: patch
---

**A release can no longer merge while a security scan of its packages fails.**

### Changed
- On `release/*` pull requests the required `dependency-audit` check always blocks, on `bun audit` and on the OSV scan. Other pull requests still only get a warning when they change no dependency.
