**`think --take` writes the answer's first statement as the take, not its section heading.**

### Fixed
- The take's claim was the answer's first line, and think's answers start with a heading (`## Answer`, `## Verdict`), so the take added to the anchor page said "Answer". Headings and horizontal rules are now skipped; an answer made only of them adds no take (`TAKE_SKIPPED_EMPTY_ANSWER`).
