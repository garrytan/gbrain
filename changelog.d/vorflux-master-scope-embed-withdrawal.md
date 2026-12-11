**Stop sending forgotten scope-page claims to the embedding provider, and keep them forgotten when they are saved again.**

### Fixed
- The fact embedding backfill (`gbrain embed`, doctor's vector coverage and the embedding migration estimates) now skips every fact a withdrawal covers by the same rule forget uses. Before, a claim forgotten on the scope page (`memory/scope`), or on a person or company name with no page, stayed eligible and its text was sent to the embedding provider.
- The two facts insert guards now treat the scope page like forget does, so a claim forgotten there and saved again on the scope page is stored as withdrawn instead of active.
- The Rust engine (off by default) applies the same rule to its insert guard and its stale-embedding count.
- Migration v350 re-creates the two guards and changes no stored row. A scope-page fact saved active before this fix stays active: the embedding backfill skips it, but search still shows it, as before this fix.
- The backfill's eligibility check for facts on a name with no page now reads the withdrawal list once, not once per fact, while that list fits in Postgres hash memory (`work_mem` times `hash_mem_multiplier`), and facts on a page skip that check. With very low `work_mem`, or very many withdrawals, the list is read again for each such fact, and the check is slower than before this fix. A count scoped to one source (doctor's vector coverage, `gbrain embed`'s estimate) reads only that source's withdrawals.
