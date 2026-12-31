**Large brains answer faster and rest between jobs, what you saved stays in more cases, and you can try the new Rust engine with one command.**

**Large brains are faster.** All numbers are from made-up brains on Postgres.
- A search of the last month with `--since` no longer hits its time limit and misses its best matches. With 800,000 pages the first one after a restart takes about 3 seconds instead of 11 to 13, later ones 0.7 instead of 1.7.
- A search that prefers recent pages went from 2.2 seconds to 0.25 on the same brain.
- With 300,000 saved facts, half of the questions to `recall` find their facts in 1.2 seconds or less. Before, it was 4.9.
- GBrain keeps the disk less busy between your questions: autopilot, status commands and the upkeep after a sync no longer read whole tables again and again.
- Other saves no longer wait while GBrain stores the facts of a large page, and a laptop that falls asleep during a save usually holds up the others for 15 seconds instead of five minutes.

**What you saved stays.**
- Files attached to a page go when you purge the page, and a purge no longer deletes a file that something else still uses.
- A page keeps the indentation of its first line. Before, a code block or list at the top lost it when the page was saved.
- A chat answer stays when the assistant answered again later with the same first words.
- A save that a crash cut off no longer stops every later sync.
- What you said to OpenClaw right before `/new` or `/reset` is archived too.
- Files in local storage no longer sit in a temporary folder that a restart empties, unless you chose that folder yourself.
- When you discard an edit in Git that a sync had already read, the page goes back too.

**Your agent reads many notes in one call.** Ask for a summary over months of chats, and it gets the matching lines of all of them at once instead of one page at a time. A preference you repeat stays on the list your agent gets at the start of a session.

**You're told when something doesn't work.** When Postgres is down, calls end within seconds, say whether a save was kept, and work again by themselves once it's back. `gbrain doctor` warns when the nightly run fails at the same step three times in a row, and commands that stopped early no longer report success. If your default source was archived, agents get an error instead of empty answers.

**Try the Rust engine, if you like.** It's a new engine of GBrain's own that needs no database, and it's a preview. It runs on Mac and Linux. `gbrain engine move --to <folder>` takes your brain there, and `gbrain engine back` returns with everything you saved meanwhile. The old brain stays where it is. There is no nightly upkeep on it yet, so wait if you count on that. If you don't switch, nothing changes: GBrain neither downloads nor runs it. [Who it's for, what's missing, and how to switch](https://github.com/garrytan/gbrain/blob/master/docs/guides/rust-engine.md).

**Security and privacy repairs. Upgrade soon if other people use your brain.** Links between pages now show each reader only what he may read. A contact you purged stays out, and what Google says about a contact goes only to the contact's own page. A login that GBrain hid in a saved chat stays hidden in more cases. The repair for a renamed page no longer shows its records to more people than before. Many of these repairs, and many of those above, began with reports by @DaCal90. Reports or code also came from @Barack-zero-to-one, @joelsartain, @Kkkkkuro, @marksy2000, @Masashi-Ono0611, @mmakunas, @onchito-walks, @Patrick-Erichsen, @PropFunderBrett, @snilssonb12, @viditjain25, @zellik32 and others. Thank you.

**What ends on or after January 12, 2027. Nothing changes in this version.**
- GBrain stops finding facts, promises and opinions in your text by itself. [Your agent saves them](https://github.com/garrytan/gbrain/blob/master/docs/guides/facts-from-your-agent.md); everything already saved stays.
- SkillOpt and `extract_entities` go. Your agent can do both jobs.
- GBrain's own spending limits go. If you want one, set `spend.hook` to a program of your own.
- Seven System One steps go: rerank, intent, evidence, answerable, injection, recall_needed and grounding. They are off unless you switched them on.

**When you upgrade:**
- Restart every running GBrain afterwards, `gbrain serve` included. Two small database migrations run by themselves. They write one setting and add one empty column, and rewrite none of your rows.
- **Does your brain hold posts or chats from before 0.60.896.0?** Run `gbrain repair long-numbers` once. It shows which long numbers, such as post IDs, an older version rounded, and puts back only those it finds a source for. It changes nothing until you confirm the preview.
- **Do two brains share one storage bucket?** Give each its own before you purge pages or remove a source: attached files are now deleted along with them, and one brain can't see what the other needs.
- Upkeep reads the links of pages with private notes once more. It calls no model and costs nothing. Until it's done, other readers may miss an open link beside a private note. `gbrain extract --stale --catch-up`, run twice, does it at once.
- A page that lost the indentation of its first line gets it back from its file at the next `gbrain sync --full`, or when you edit that file.
- If a script of yours checks the exit code of `gbrain extract --stale`, `gbrain extract all` or `gbrain integrity auto`: they now end with 1 when the work didn't get done.
- If you come from a version before 0.60.896.0, read [its upgrade notes](https://github.com/garrytan/gbrain/releases/tag/v0.60.896.0) too.

### Known issues
- Only on the way back from the Rust engine: a page made from one with an older label, such as `access: confidential`, can keep a private mark that you never set. No text is lost. To take the mark off, save the page with `visibility: world`.
- A page you wrote yourself that carries an Apple contact's ID can still be deleted when that contact goes. It's kept for 72 hours.
- What you typed after a slash command in a Claude Code session from before December 7, 2026 may be gone if an earlier version read that session on or after that day and you had no conversation archive.
- A file that an earlier version deleted from the file storage when you purged its page doesn't come back. `gbrain doctor` names pointers in your notes folder that lead to nothing, so you can put the originals back from a backup.
- `gbrain doctor` can't see a backup you made with `pg_dump`.
- The known limits under 0.60.893.0 still apply, and so do the known issues under 0.60.891.0, except the ones repaired in 0.60.895.0 and 0.60.896.0.
