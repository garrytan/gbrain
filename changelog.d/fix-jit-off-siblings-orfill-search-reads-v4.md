**Disable PostgreSQL LLVM JIT per statement on identity-sibling, OR-fallback token-share, and private-filtered hot search reads.**

### Fixed
- Identity-sibling lookups in `readIdentitySiblings` and private-filtered `siblingCanonical` now pass statement-local `jitOff` so PostgreSQL does not spend a full second compiling correlated visibility predicates under default `jit = on`.
- Private-filtered keyword OR-fallback and `orFill` token-share reads (`readOrTokenShares`) now pass statement-local `jitOff` when querying `pg_stats` element frequencies while keeping local CLI searches within their cold round-trip budget.
- Hot private-filtered search reads routed through `engine-sql/search-reads.ts` and `engine-sql/alias-fanout-reads.ts` (`findPagesByTitles`, `supersedingPageSlugs`, `aliasCanonicalRefs`, and `readPageTwinCandidates`) now forward statement-local `jitOff` through the PostgreSQL SQL executor while leaving global server settings, caller transactions, visibility rules, and ranking unchanged.
