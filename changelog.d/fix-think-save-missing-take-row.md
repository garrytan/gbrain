**`think --save` skips a cited take row its page does not have instead of failing after the page is published.**

### Fixed
- A citation `[slug#N]` of a take row the page does not have hit the `synthesis_evidence` foreign key after the synthesis page was published: the save printed no "Saved", exited 1 and recorded no evidence. Such a citation is now skipped with `CITATION_TAKE_NOT_IN_BRAIN: <slug>#<row>`, like a citation of a missing page, and a page that holds the cited row wins over a same-slug page that does not.
