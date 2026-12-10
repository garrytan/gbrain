**Include migrated legacy meeting notes in attendance repair and tighten retired-meeting publication checks.**

### Fixed
- Include migrated `note` pages carrying `legacy_type: meeting` across attendance-repair preview, preparation, and apply while keeping frontmatter unmaterialized and respecting retired meeting suppression.
- Recheck quarantine status and slug identity before writing meeting timeline entries, and pin meeting content hashes in managed timeline intents so concurrent edits, renames, or quarantine markers drop stale rows.
- Preserve explicit body wikilink mentions when reconciling a stale live checkout against an already retired database meeting without restoring inferred plain-text or frontmatter attendance.
