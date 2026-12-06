**A member's write can no longer create over, or learn from, a private page the member cannot read.**

<!-- behavior-change: household_hidden_subject_placement -->

### Fixed
- On a Rust brain, a member's write tools (`ontology_propose`, `put_page`, links, timeline entries, raw data, tags, `append_page`, `edit_page`, `delete_page`, `restore_page`, `takes_add` and `household_add`) used to read a private page the member cannot see as "no page" and go ahead as a create over it. They now refuse with the same `page_not_found` answer an unknown private page gets, so the refusal tells the member nothing new. `test/engine-parity/member-writes-on-hidden-pages.test.ts` holds every arm to that.
- On a Rust brain, a member's `extract_entities` no longer writes a stub over a private page when the text names a person whose page the member cannot read. It skips that name as not found, as PGLite does.
- A delegated (subagent) write that may create a page now refuses a private page its read cannot see with `permission_denied`, instead of treating the page as a create.
- A household write that waits in the queue is now prepared with no caller's access, even when a caller waiting on its own write runs the queue, so one caller's view never decides another caller's record.

### Changed
- household_add: a member who cannot read the subject page now files the record as unclassified (adults only in the normal folder, or the team it asked for) on every engine; before, PGLite and Postgres used the hidden page's stored role.
- A member's edit of a shared household record about a subject the member cannot read treats that subject as missing, so the record can only narrow to adults. Marking a kids-team record about a child the member cannot read is refused with `household_reclassify`.
- A remote change to a page's household role leaves the household records the caller cannot read as they are.
- household_add: a record the earlier release queued and had not yet written when the brain upgraded, sent by a key bound to the owner about a page only the owner reads, is now refused with write_resubmit_required when reading the page as the owner and as another member would file it differently; a subject role the same request set may already be saved, and sending it again with a new request_id writes it. Brains with no owner member bound are not affected.
- New error code `write_resubmit_required` (retryable). The refusal and the later write receipt both say that a subject role may already be saved, and that the resend needs a new `request_id`.

### Known limitations
- extract_entities tells a member whether a hidden page exists (missing vs hidden, and soft-deleted private pages answer skipped) on every engine; this predates the Rust work.
- household_add: if a page's visibility changes between the reply and the queued write, the stored audience can differ from the one the reply named; a retry recomputes it.
- Remote admin sync places household records by the subject page's stored role, even when the caller cannot read that page; the file's author, not the caller, decides placement.
