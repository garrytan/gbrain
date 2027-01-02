**The web admin can now import ChatGPT and Claude history: preview, a sample of five, everything, and a daily sync.**

### Added
- `gbrain serve --http` has the calls for it under `/admin/api/v1/conversations`, for the owner's admin session: what would be new, already there, continued or unsure before anything is saved, progress while a run goes on, stopping it, and an answer for each conversation that may be the same as an older page. A run goes on when the page is closed.
- A running `gbrain serve --http` now does the daily sync of every service with `connectors.<provider>.auto_sync` on, without autopilot. It is still off until you turn it on. A sign-in with a name of its own goes along once its source is named.
