---
important: data-loss
---
**`gbrain doctor` no longer tells you to delete a page that holds something its copy doesn't.**

### Fixed
- When a top-level page and a page in a folder had the same text, doctor (`content_hash_duplicates`) printed a command to delete the top-level page, even when the two names had nothing in common. Following it on a real page, for example one you had copied into an archive folder, lost its links, timeline, facts and earlier versions for good 72 hours later. Doctor now prints the command only when the folder page has the same name and the top-level page has no file of its own and nothing its copy lacks. Every other pair is listed with what the top-level page holds, so you can decide.
- When the pairs are in several sources, doctor says which source each pair is in.
- Deleting an event page (`life/events/…`) now removes its row from the timeline of the meeting it belongs to at once, for you and for connected agents. Until now `get_timeline` and `get_page` kept showing it for up to 72 hours. Restoring the event brings the row back.

If you followed the old advice in the last 72 hours, `gbrain restore <slug>` brings the page back.
