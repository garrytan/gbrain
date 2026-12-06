**A member's write no longer goes ahead as a create over an existing private page the member cannot read.**

<!-- behavior-change: household_hidden_subject_placement -->

### Fixed
- On a Rust brain, a member's write tools (`ontology_propose`, `put_page`, links, timeline entries, raw data, tags, `append_page`, `edit_page`, `delete_page`, `restore_page`, `takes_add` and `household_add`) used to read a private page the member cannot see as "no page", and the tools that can create a page went ahead as a create over it. They now refuse with `page_not_found`, and `remove_link` removes nothing. The refusal names the slug at most and never shows what the page holds. `test/engine-parity/member-writes-on-hidden-pages.test.ts` holds PGLite, Postgres and single-user Rust to that; a multi-user network server refuses the member's key before the tool runs.
- On a Rust brain, a member's `extract_entities` no longer writes a stub over a private page when the text names a person whose page the member cannot read. It skips that name as not found, as PGLite does.
- Inside the server, the check a delegated (subagent) write runs before it may create a page now refuses a page that its privacy mark hides from the read with `permission_denied`, instead of treating the page as a create. No tool a subagent may call reaches this check with a create today.
- A household write that waits in the queue is now prepared with no caller's access, even when a caller waiting on its own write runs the queue, so one caller's view never decides another caller's record.

### Changed
- household_add: a member who cannot read the subject page now files the record as unclassified (adults only in the normal folder, or the team it asked for) on every engine; before, PGLite and Postgres used the hidden page's stored role.
  When the same call sets that subject's role (`about_role` or `child`), the call is refused and nothing is written.
- A member's edit of a shared household record about a subject the member cannot read treats that subject as missing, so the record can only narrow to adults. Marking a kids-team record about a child the member cannot read is refused with `household_reclassify`.
- A remote change to a page's household role leaves the household records the caller cannot read as they are.
- household_add: a record the earlier release queued and had not yet written when the brain upgraded, sent by a key bound to the owner about a page only the owner reads, is now refused with write_resubmit_required when reading the page as the owner and as another member would file it differently; a subject role the same request set may already be saved, and sending it again with a new request_id writes it. Brains with no owner member bound are not affected.
  Filing it differently means a different audience or team. A queued record whose request was already marked as the owner's own write is placed by one reading and is not held for resubmission.
- New error code `write_resubmit_required` (retryable). The refusal and the later write receipt both say that a subject role may already be saved, and that the resend needs a new `request_id`.

### Known limitations
- extract_entities tells a member whether a hidden page exists (missing vs hidden) on every engine, which predates this release; with this release, soft-deleted private pages also answer skipped.
- Several write tools (`put_page`, `ontology_propose`, tags, `append_page`, `edit_page`, `delete_page`, `restore_page` and `takes_add`) answer a private page and a slug with no page differently, so a member can still tell that a page exists at a slug it names.
- On a brain without managed writes, a member's `extract_entities` can still write a stub over a private page the owner creates while the call runs. A fix is planned.
- household_add: if a page's visibility changes between the reply and the queued write, the stored audience can differ from the one the reply named; a retry with a new request_id recomputes it, and a retry with the same request_id leaves the stored record unchanged.
- household at-risk check: a member's record about a child whose page the member cannot read is filed unclassified, so the check later reports it as stale and leaves it out of the reminder. From that, the member can tell a hidden child page from a missing one. This happens on every engine when the writer's access hides the child page; a fix is planned.
- Remote admin sync places household records by the subject page's stored role, even when the caller cannot read that page; the file's author, not the caller, decides placement.
