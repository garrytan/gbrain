---
important: data-loss
---
**A saved chat answer stays when the assistant answered again later and the new answer starts with the same words.**

### Fixed
- **Importing or archiving a chat again never puts a later answer in an earlier one's place.** When the last saved answer was "…is 40" and the chat now said "…is 400" at another time, GBrain took it for the same answer still being written and dropped the first one with its time. Both are kept now. The same holds for a message without a time of its own and for Grok, whose times move. An answer that grew within the same minute is still saved once. Reported by @Masashi-Ono0611 (#15021).
- `schema_lint` with an empty pack name answers `pack_not_found` instead of the report for the active pack. Reported by @Masashi-Ono0611 (#14966); Contributed by @viditjain25 (#14973).
- The nightly watcher closes its issue when the failed job passes again under a name with another run id in it, or after the job was renamed (#6841, #7338).
