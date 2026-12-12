---
important: security
---

**Apply existing page redaction, quarantine omission, and room access marking to optional timeline entries returned by page reads.**

### Fixed
- Run retrieval output redaction across optional timeline entries returned by `get_page` so secret redaction matches `get_timeline` for both local and remote reads.
- Omit optional timeline entries before querying or projecting when a page is quarantined for the caller.
- Mark optional timeline entries in room access checks alongside the page body so room handling matches standalone timeline reads.
