**The web admin can now import ChatGPT and Claude history: preview, a sample of five, everything, and a daily sync.**

### Added
- `gbrain serve --http` has the calls for it under `/admin/api/v1/conversations`, for the owner's admin session: what would be new, already there, continued or unsure before anything is saved, progress while a run goes on, stopping it, and an answer for each conversation that may be the same as an older page. A run goes on when the page is closed.
- A running `gbrain serve --http` now does the daily sync of every service with `connectors.<provider>.auto_sync` on, without autopilot. It is still off until you turn it on. A sign-in with a name of its own goes along once its source is named.

### Changed
- An older page with a conversation's ID that writes the first answer or the first question differently no longer holds the conversation back: that message and the new ones are saved. Lists, headings, tables and quotes that another program marked in another way count as the same text.
- When you archive or remove the source that older pages are in, the next connector sync says how many conversations it had left on them. `--full` saves those again.
- An import says when older pages that already hold a conversation are in another source, because a search finds those only when it reads that source.
- `gbrain connectors sync` no longer runs beside another sync of the same sign-in: it says that one is running and changes nothing.
- A chat service that stops answering in the middle of a request no longer holds up a sync for good: after three minutes the request counts as failed and the sync goes on.
