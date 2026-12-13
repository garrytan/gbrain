**Disable Postgres JIT compilation per statement during identity-sibling lookups.**

### Fixed
- Identity-sibling candidate lookups in `readIdentitySiblings` now pass the existing per-statement `{ jitOff: true }` option on `executeRaw`, avoiding LLVM compilation overhead on Postgres without changing query results, privacy filters, or session and transaction settings.
