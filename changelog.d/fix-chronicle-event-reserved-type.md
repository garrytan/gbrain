**Life Chronicle keeps owning its event pages after an unchanged rewrite (#11370).**

### Fixed
- A writer that reads a chronicle event page back and rewrites it unchanged (a provenance re-stamp, a reserved-key sweep, any put_page round trip) no longer makes the chronicle treat the page as operator-edited. The content hash is order-sensitive and jsonb reorders frontmatter keys, and the rewrite also drops the parser-reserved `type` key the event writer stored, so the hash the ledger owns no longer matched. Every later re-judge of the depth page was held `no_proof` (doctor `generation_held`) with no release path. `judgeTarget()` and the retire check now also accept the page's as-written hash (`eventHashAsWritten()`); a real operator edit still hashes differently and stays protected.
