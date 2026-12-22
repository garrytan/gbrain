**Tool calls over a database on another host wait for fewer round trips.**

### Changed

- A tool call no longer waits for its request-log row, and reads that do not use each other's result go to the database together: the two token lookups, the config and source rows, `get_page`'s trust and hold reads, `get_backlinks`' excerpt and status reads, and a member's folder rules. (#12456, #12301)
- A keyword-only search looks up exact names once instead of twice when it fills up with pages that hold only some of the words, and matching facts too when it has no token budget. (#12456)
