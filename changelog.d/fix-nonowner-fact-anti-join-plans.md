**Remote non-owner fact lookups stay fast on large PostgreSQL brains.**

### Fixed
- Rewrote the quarantined-provenance and deleted-page fact eligibility predicates as isolated equality subqueries instead of pulled-up anti-joins, preventing PostgreSQL 16 and 17 from scanning entire source or deleted-page indexes per fact under non-owner visibility filters while preserving hashed plans when few or zero pages are deleted (reported by @AhsanFazal in #11497).
