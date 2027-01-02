**Life Chronicle no longer drops a page's events when one event's shortened title ends in a space.**

### Fixed
- **Chronicle events with long summaries on unmanaged brains** — an event title is the first 120 characters of its summary. When that cut ended on a space, the saved title differed from the one the publication checked for, so none of the page's events were saved and the page was reported as `superseded`. The title is now trimmed before it is saved.
