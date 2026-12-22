---
bump: patch
important: data-loss
---

**Undoing a learned fact no longer erases every copy of it, and similar-looking facts and dated events are no longer merged by mistake.**

### Fixed
- `learned_undo` on a fact that has active duplicate copies is now refused. Before, it removed every copy and blocked the claim from being learned again. A remote caller is not told about copies it cannot read. Undoing a fact that has a single copy works as before.
- `learned` no longer lists the same fact several times, or lists a claim that a newer one has already ended.
- Facts whose text differs only in a sign, comparison, path case, or similar detail, such as `-5ms` and `5ms`, are kept apart when they are saved, recalled, and repaired.
- An event that comes up again more than 60 days later is now kept as a separate event, so a 2025 audit and a 2026 audit are two facts. Mentions at most 60 days apart count as one event, shown with its earliest date, and the result is the same whatever order your conversations are read in.
- When two pages mention the same dated event, purging one of them no longer stops the event from being read again from the other. The event goes when the last page that states it is purged.
- `query` without a token budget no longer spends several of its saved-fact rows on copies of one fact.

### Known limits
- When two pages state the same fact, GBrain still stores it under only one of them, unless it is an event dated on different days. If that page is deleted, the fact disappears until the page is restored or the fact is extracted again from the other page. If that page is purged, the claim stays blocked even when the other page is extracted again. This release does not change either behavior.
- An identical event that really happens again within 60 days, such as a weekly or monthly one, still counts as one. A long run of them, each at most 60 days after the last, is also one event.
- GBrain stores one row for each day an event was mentioned and counts them as one when it reads them. `remember` therefore reports a repeat on another day as saved instead of as a duplicate, and `gbrain repair duplicate-facts` leaves those rows in place.
- With a token budget, `query` still shows identical events as one row whatever their dates, with how many times they were stated and when last.
- An event first saved without a date is stored under its page's date. Saving it again with a date more than 60 days from that one adds a second event.
- `forget` works by wording, so forgetting one of two such events, for example the 2025 audit, also forgets the 2026 one.

<!-- behavior-change: event_occurrence_window_60d -->
