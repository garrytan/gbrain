**Avoid slow PostgreSQL full-pair withdrawal joins and full-table entity scans on large brains (#11477, #11461).**

### Fixed
- Stop PostgreSQL from comparing every incoming fact against every withdrawn fact during fact-fence publishing and malformed-fence checks by matching current and legacy fingerprints with equality joins and scoped subject filters (reported by @exGeni in #11477).
- Stop PostgreSQL from scanning every page in entity lookup under remote read policies by finding matching page IDs first and probing only those rows by primary key while keeping all visibility, lineage, and access rules unchanged (reported by @speech115 in #11461).
