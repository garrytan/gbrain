<!-- behavior-change: repeated_fact_stays_on_startup_list -->
**A preference you repeat stays on the list your agent gets at the start of a session.**

GBrain recognized a repeat but kept only the first date, so a preference you had told your agent five times looked as old as the first time, and dropped off the list. Now the last time you said it counts, and so does every day you repeated it.

### Added
- When you say a saved fact again, GBrain records when. The session-start list ranks the fact by that date, even when it was first saved long ago, and ranks it higher the more days you said it on (the last ten are kept). The original date stays and is shown next to it (`created_at` and `last_confirmed_at`).
- It works through `remember` with `content_origin: "user_said"`, `extract_facts`, automatic capture and conversation import. No model call and no new setting.

### What stays the same
- Only your own words count. An agent that saves again what it just read changes nothing, and neither does a page or a turn read from outside text.
- A fact you forgot, purged or replaced, or one that expired, stays gone when someone repeats the old wording. A private fact stays private. Quoted and untrusted text doesn't move up.
- Recall keeps its order and its confidence numbers. For a repeated fact, the session-start list can therefore show a higher confidence than `gbrain recall`.
- The dates are kept in the database, not in the Markdown page. They survive syncs. If you rebuild a brain from its files alone, the fact ranks by its original date until you say it again.
