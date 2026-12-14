**Remote non-owner fact lookups stay fast on large PostgreSQL brains.**

### Fixed
- Rewrote the quarantined-provenance, deleted-page, and page re-derivation fact eligibility predicates as isolated equality subqueries instead of pulled-up anti-joins, preventing PostgreSQL 16 and 17 from scanning entire source, deleted-page, or pages tables per fact under non-owner visibility filters while preserving hashed and short-circuited plans when few or zero pages are deleted or pending re-derivation (reported by @AhsanFazal in #11497).
