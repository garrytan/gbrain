---
important: data-loss
---
**`gbrain doctor` no longer tells you to delete a page because another page has the same text.**

### Fixed
- When a top-level page and a page in a folder had the same text, doctor (`content_hash_duplicates`) printed a command to delete the top-level page, even when the two names had nothing in common. If you followed it on a real page, for example one you had copied into an archive folder, its links, timeline, facts and earlier versions were gone for good 72 hours later. Doctor now lists the two pages, says which source they are in when there are several, and leaves the choice to you.
- Deleting an event page (`life/events/…`) now removes its row from the timeline of the meeting it belongs to at once, for you and for connected agents. Until now `get_timeline` and `get_page` kept showing it for up to 72 hours. Restoring the event brings the row back.

If you followed the old advice in the last 72 hours, `gbrain restore <slug>` brings the page back.
