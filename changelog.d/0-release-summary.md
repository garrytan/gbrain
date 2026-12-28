**What you or your agent add to a synced page now stays.** Notes on the page of an email thread, event or contact stay when the item changes, facts and tags move with it when it gets a new name or date, and your additions are no longer lost when the item is deleted at its source.

**Less comes back and less gets lost.** A thread, event or contact you purged stays out when it changes at its source, and a day you deleted from the conversation archive stays deleted. The nightly cycle no longer deletes a note whose title or heading says more than its name, restoring a lost fact no longer ends facts on other pages, and the Claude Code and Codex hooks save long sessions whole.

**A new install now sends anonymous usage counts, after showing a notice. Nothing changes if you already have GBrain.** It sends, at most every 6 hours: whether setup, upgrades and checkups worked and how long setup took, which `gbrain` commands and tools ran and how often, error codes, which agent you connected, roughly how many pages you have, your GBrain version and how it is installed, and your kind of system. Never your pages, searches, file or folder names, or the text of errors. There is no install ID, and the first counts go out a day later at the earliest. In Europe, with UTC or no time zone, and on cloud machines, containers, WSL and Windows, GBrain asks first and sends nothing without a yes. **Turn it off with `gbrain telemetry off`.** See what is sent with `gbrain telemetry show`.

**Your agent can ask to buy something, and you pay with one yes on your phone.** It does nothing until somebody saves a card. It pays only after your yes with Face ID, for each purchase, through the Aside browser on a computer of yours that is on. Give the card a low limit of its own, or use a virtual card: that limit is the real protection. [How it works and what it can't stop](https://github.com/garrytan/gbrain/blob/master/docs/guides/card-payments.md).

**Large brains are quicker.** Saving a fact about a person or company with thousands of facts, searching for them by name, opening their page and saving a large page no longer take many seconds, and a date or type filter on a large Postgres brain keeps its closest matches far more often.

**The spending program an upgrade installed no longer stops calls that none of your limits covers, search included.** `--max-cost-usd` is now obeyed too: `gbrain embed`, `reindex`, `book-mirror`, `jobs submit` and `doctor --remediate` accepted it and ignored it, so a run with `--yes` had no limit.

**Several agents can add to one page at the same moment without colliding,** messages other agents wrote are no longer saved as your words, and imports keep email addresses and names.

**The first Rust engine, an experiment that was off by default, is removed.** PGLite and Postgres brains are not affected.

**Before you upgrade:**
- Restart `gbrain serve` if it runs all the time. The upgrade builds new indexes; on Postgres GBrain keeps running while it does.
- `gbrain enrich` and the nightly `enrich_thin` step are gone, because they could replace what you wrote with the model's reply. Remove `gbrain enrich` and `gbrain jobs submit enrich` from scripts and cron jobs (the second one doesn't tell you it's gone); your agent fills thin pages now.
- After you upgrade: if you have run `gbrain extract links --source db` before, as the v0.60.887.0 notes suggested, run it once more. An earlier run could show people again at companies they had left; this one brings the end dates back. It calls no model.
- If your config says `engine: rust`, this version can't open that brain. [Export it](https://github.com/garrytan/gbrain/blob/master/docs/guides/recover-old-rust-brain.md), or go back with `gbrain init --pglite`.

### Known issues
- Forgetting a fact about one person also ends the same fact about someone who has no page. Saving it for them again reports success, but it stays ended ([#14660](https://github.com/garrytan/gbrain/issues/14660)).
- When `gbrain sync` reads a page, it keeps only the facts the model rates highest and drops the others, after the call was paid. `gbrain put` keeps them ([#14663](https://github.com/garrytan/gbrain/issues/14663)).
- Some facts read from a Slack day or a meeting stay lost when the old text comes back ([#14572](https://github.com/garrytan/gbrain/issues/14572)).
- **GBrain's cost figures are estimates from its own price table. Your provider's bill is what counts.** For Chinese, Japanese and Korean text, some dream steps count too few tokens before a call ([#12678](https://github.com/garrytan/gbrain/issues/12678)).
- **If you set `purge.retention_hours`, don't run `gbrain pages purge-deleted --yes`,** even if `gbrain doctor` proposes it. It ignores this setting, always uses 72 hours, and keeps no copy ([#14116](https://github.com/garrytan/gbrain/issues/14116)).
- Card payments are new. We tried them with test cards and test shop forms, not yet with a real card at a real shop, and [some checkouts don't work](https://github.com/garrytan/gbrain/blob/master/docs/guides/card-payments.md#checkouts-that-dont-work).
- **Your agent can't read a page after marking it private.** This happens on a normal install for one person. You can still read the page with the `gbrain` command.
- **On a shared brain, someone who marks a page private can't read it any more, not even in their own source.** Until this is fixed, only the brain's owner should use the mark.
- With `particle-1`, a pasted text that claims the user confirmed it can still be saved as the user's own words (2 of 59 test texts).
- When a take isn't in its page's takes table, the next takes step still retires it. Its claim and outcome are kept, but the drift decision and the citations that refer to it are removed. This happens on renamed and unrenamed pages alike, as before.
- A connection that accepts only entries from a certain trust level can still see a less trusted entry in a page's text. No change is planned.
- A background import can pay for one file's embeddings twice. This happens if the database is away after they were paid for and also when the job records that it stopped, or when a later `gbrain sync` picks the file up.
- A page that is edited while the model reads it is judged again, and paid for again, if the edit changed the part the model reads.
- **If an agent may read only a small part of your brain,** a search can return far-off pages in place of the right one. The same question can give either answer.
- **In a context pack with a small `budget_tokens`,** the line saying newer mentions weren't loaded can appear although nothing was left out, and a saved fact is dropped to make room for it.
- Going back to a version of a Google page that was saved before this update can still put old connector text into its notes.
- After a deleted contact's page is purged, another contact of the same name can take the name and get what `gbrain remember` had saved about the first.
- `gbrain repair generations --mode restore` refuses a page whose facts table holds a line of your own, though `gbrain doctor` calls it restorable, and a lost fact whose write also renumbered the rows isn't reported.
- `gbrain learned` names the same thin pages every night until they are filled, and without a known owner it gives no reason.
- Without managed writes, a page you save while a Google sync is bringing in that same contact can lose your text. `gbrain history` still has it.
- A search filtered by a type and a date can leave out some of the nearest pages without saying so.
- When more than 50,000 characters of a saved session wait, atom extraction reads the newest 50,000. Synthesis still reads a long session whole.
- After `gbrain pages unpurge` without managed writes, unchanged Google mail comes back only with its next message.
- **`sync.exclude` works reliably as a plain comma-separated list.** Written another way, it can let excluded folders in, so check it with a test file.
- The opt-in Rust engine (`rust-next`) isn't meant for private pages yet.
- Calls and finished archive days that a build of `master` already saved with a login in clear stay as they are, also when they are imported again. Chats saved by a release aren't affected by this.
- The other known issues of [v0.60.883.0](https://github.com/garrytan/gbrain/releases/tag/v0.60.883.0) also apply to this version. Fixed since then: #13161, #13330, #13401, #13452, #13468, #13501, #13568, #13736, the purge preview that could show less than a purge removes, and a `sync.exclude` entry that starts with a slash (part of #13603). The nightly cleanup now keeps a copy of each page it erases (`gbrain pages kept`). The fixes planned there for December 26 and December 30 aren't in this version.
