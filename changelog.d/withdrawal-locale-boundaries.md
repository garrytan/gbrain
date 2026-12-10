**Forgotten facts keep the source database's text-matching rules after a Rust store copy.**

### Fixed
- Use one validated text rule for withdrawal checks, local withdrawal writes, and private backing facts. Fresh native stores no longer match distinct Unicode claims through a different rule.
- Keep punctuation-equivalent legacy withdrawals effective in refusal, discovery, and replacement checks.
- Purge, expiry, discovery and claim checks on a store copied from an en-US database use that database's text rules, so a purged or forgotten claim is not saved again.
- `gbrain engine shadow reseed --yes --expect <plan_hash>` and `gbrain engine shadow seed --restart` now work on an old shadow store that every normal open refuses.

### Changed
- Seeded stores with unknown text rules refuse use until a verified non-destructive reseed into a new store. Existing data remains intact.
- A shadow seed refuses a primary database whose text locale is not C.UTF-8 or en_US UTF-8, checked by name and by probe.
- A refused open after a crash may still let the database library rewrite the store's housekeeping pages; the stored records stay the same.
- Older addons refuse stores that require the new seed metadata. Native store format and the default engine stay unchanged.

<!-- behavior-change: withdrawal_seed_text_rules -->
