**Avoid slow PostgreSQL full-pair withdrawal joins and full-table read-policy entity scans on large brains (#11477, #11461).**

### Fixed
- Stop PostgreSQL from comparing every incoming fact against every withdrawn fact during fact-fence publishing and malformed-fence checks by matching current and legacy fingerprints with equality joins and scoped subject filters (reported by @exGeni in #11477).
- Bound expensive remote read-policy checks during entity lookup to only pages whose titles match the query via primary-key probes in a single statement, while title matching still scans live in-scope pages and all visibility, lineage, and access rules stay unchanged (reported by @speech115 in #11461).
