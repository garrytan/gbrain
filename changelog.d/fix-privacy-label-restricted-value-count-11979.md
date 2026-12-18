**`gbrain doctor` counts every distinct ignored privacy label on readable_by pages of a git-backed brain, past the first 1,000.**

### Fixed
- **`privacy_label_ignored` value count on restricted pages** — On a git-backed brain the check scans pages that name readers (`readable_by` or a folder rule) with an ignored access or confidentiality label in a second query, which returns at most 1,000 values with a count of all it found. `value_count` used the count of the first query only, so with 1,001 distinct values on such pages it reported 1,000 while calling the count exact. It now takes that query's count too. (#11979)
