**Remote non-owner fact lookups stay fast on large PostgreSQL brains.**

### Fixed
- Rewrote the quarantined-provenance, deleted-page, and page re-derivation fact eligibility predicates as isolated equality subqueries with empty-state short-circuits, removed duplicate quarantine filters beside `projectionEligibleSql`, and applied transaction-local `jit = off` on hot-path PostgreSQL fact reads so PostgreSQL 16 and 17 retain HNSW and indexed plans without LLVM JIT spikes for both owners and non-owners (reported by @AhsanFazal in #11497).
