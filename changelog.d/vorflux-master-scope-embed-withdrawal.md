**Stop sending forgotten scope-page claims to the embedding provider, and keep them forgotten when they are saved again.**

### Fixed
- The fact embedding backfill (`gbrain embed`, doctor's vector coverage and the embedding migration estimates) now skips every fact a withdrawal covers by the same rule forget uses. Before, a claim forgotten on the scope page (`memory/scope`), or on a person or company name with no page, stayed eligible and its text was sent to the embedding provider.
- The two facts insert guards now treat the scope page like forget does, so a claim forgotten there and saved again on the scope page is stored as withdrawn instead of active.
- The Rust engine (off by default) applies the same rule to its insert guard and its stale-embedding count.
- Migration v350 re-creates the two guards and changes no stored row. A scope-page fact saved active before this fix stays as it is, and the backfill and forget-aware reads skip it.
- The backfill's eligibility check for facts on a name with no page now takes one pass over the withdrawal list, not one per fact.
