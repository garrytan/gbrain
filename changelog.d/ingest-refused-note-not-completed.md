---
important: data-loss
---
**A note that `POST /ingest` can't store is reported instead of lost.**

### Fixed
- On a brain without managed writes, a note with unreadable frontmatter, a tag over the limit or a size over the page limit was not stored, but its `ingest_capture` job said `completed` and gave no reason. The job now ends `dead` on its first attempt with the code, the reason and the line to fix, as on a managed brain (#13500).
- Sending such a note again starts a new attempt. That also holds for notes lost before this version, whose old job used to answer for them.

Thanks to @DaCal90 for the report.

<!-- behavior-change: ingest_refused_note_not_completed_13500 -->
