**Forgotten facts keep the source database's text-matching rules after a Rust store copy.**

### Fixed
- Use one validated text rule for withdrawal checks, local withdrawal writes, and private backing facts. Fresh native stores no longer match distinct Unicode claims through a different rule.
- Keep punctuation-equivalent legacy withdrawals effective in refusal, discovery, and replacement checks.

### Changed
- Seeded stores with unknown text rules refuse use until a verified non-destructive reseed into a new store. Existing data remains intact.
- Older addons refuse stores that require the new seed metadata. Native store format and the default engine stay unchanged.

<!-- behavior-change: withdrawal_seed_text_rules -->
