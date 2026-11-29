**The Rust engine shadow now compares private page, link, timeline and keyword-count reads instead of recording them all as missing capability.**

### Fixed
- In shadow mode, a page, page-list, link, backlink, timeline or keyword-count read that hides private pages was always recorded as `capability_missing`, so those six reads never counted toward the swap criteria. The shadow now runs them on the Rust store under the same privacy policy the primary used and compares the answers.
- A read the store cannot judge the same way as the primary still refuses by name and never returns a wrong answer. These reads refuse: a caller record on a brain with members or reader-limited pages (`folder_rules_unseeded`), a caller with a private-readable grant reading pages (`private_grant`), a brain with a global owner-only mark (`owner_only_closed`), a timeline on a brain with an owner-only source (`owner_only_lineage`) and a page whose text has a withdrawal overlay (`withdrawal_overlay`). Each refusal is counted by its reason in `engine shadow status`.
- The shadow seed now keeps a record of the owner-only marks it cannot copy, so the store stays guarded after the seed. A store seeded before this build holds no such record: reseed it.
- Link and backlink reads from the MCP tools stay uncompared, because their page and date filters are not ported yet.

### Upgrade note
- This change starts a new shadow evidence epoch. Restart every gbrain process after upgrading, or shadow counts restart. The day count, the read count and the per-operation count of the swap criteria start again from zero.
