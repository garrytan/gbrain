**What you saved stays in many more cases, your API keys can come from 1Password and go there, and long pages are found by meaning again.**

**What you saved no longer gets lost.** Each of these could happen before without a message.
- A page you wrote yourself about a contact, an event or a meeting stays when a sync runs. It could be written over or deleted.
- When two folders have files with the same name, importing or syncing the second one no longer replaces the notes and files of the first.
- What you type into a note in the moment GBrain replaces its file is kept.
- Rewriting a page no longer deletes its dated entries when the new text only looks as if it had them. If a file comes in without most of its Timeline, GBrain tells you and names the command that brings the page back.
- A fact that two notes state stays when you delete one of them. A weight or price that goes back to an earlier value is saved again.
- An allergy, a hard limit or a size you told GBrain no longer drops out of your profile.
- Saving a list of long post IDs never writes the neighbor's ID.
- Backups to Git go on after a commit was killed, and wait while you rebase.
- Conversations you exclude reach no automatic model call any more, and imported chats and podcasts keep all their messages and episodes.

Several entries below say how to get back what an earlier version lost.

**API keys from 1Password, and to 1Password.** Save a key in a 1Password vault, tag it, and GBrain uses it and follows every change. Keys you saved in GBrain can go to that vault too, if you pick them. GBrain opens only items you tagged for it, and nothing goes to 1Password that you didn't pick. Until you set up `gbrain custody`, the keys and the 1Password token are readable text in a file on GBrain's computer. [How to set it up](https://github.com/garrytan/gbrain/blob/master/docs/guides/onepassword-sync.md)

**The key that unlocks your encrypted sign-ins can move.** It can come from a secret file of your host, apart from the data disk. Then a copy of that disk alone doesn't open the encrypted sign-ins, and an update that empties the home folder doesn't lose the key. If you use encryption already, you can move to such a file without the recovery key. [How it works](https://github.com/garrytan/gbrain/blob/master/docs/guides/credential-custody.md)

**Long pages are found by meaning again.** Some long pages and older conversations never got embeddings, because they waited for an approval nobody saw. Now they start by themselves. What that can cost is under "When you upgrade".

**Less waiting.**
- On a large Postgres brain, new questions limited by date, type or a small source took a third to a quarter of the time in a test with a million passages: 0.7 seconds instead of 2.2.
- Searches stay quick while a very large source syncs, and a save no longer waits minutes while its source takes in new commits.
- GBrain's OpenClaw plugins no longer stop the whole gateway at each tool call that your agent policy checks.

**Help from the first session.** The plugins for Claude Code and Codex now start each session with what GBrain has ready. In long Claude Code sessions, the notice to save what matters comes before every compaction again.

**See who uses your keys.** The Request Log on the dashboard shows from which address each call came, for the owner only.

**The Rust engine, a preview you can choose.** It needs no database and runs on Mac and Linux. 0.60.897.0 told you to wait, because saves could stay behind on the way back. That is repaired, and a move gets through while your agents go on saving. The page of this release says whether the engine's program comes with it. [Who it's for, what's missing, and how to switch](https://github.com/garrytan/gbrain/blob/master/docs/guides/rust-engine.md)

**Security and privacy repairs. Upgrade soon if other people use your brain.** A summary made from a private page stays private in more ways of naming that page, and a contact that gets a new ID at Google keeps its page and its private mark. Many of these repairs, and most of those above, began with reports or code by @DaCal90. Reports also came from @joelsartain, @Shyrka973 and @thebergerking91. Thank you.

**What ends on or after January 12, 2027. Nothing changes in this version.**
- GBrain stops finding facts, promises and opinions in your text by itself. [Your agent saves them](https://github.com/garrytan/gbrain/blob/master/docs/guides/facts-from-your-agent.md); everything already saved stays.
- SkillOpt and `extract_entities` go. Your agent can do both jobs.
- GBrain's own spending limits go. If you want one, set `spend.hook` to a program of your own.
- Seven System One steps go: rerank, intent, evidence, answerable, injection, recall_needed and grounding. They are off unless you switched them on.

**When you upgrade:**
- Restart every running GBrain afterwards, `gbrain serve` included. Four database migrations run by themselves. They build four small indexes and add columns to the request log. On a very big Postgres brain that can take minutes; the entry about kept write requests below says how to do the longest part beforehand.
- **Long pages that an earlier version marked as too large get embeddings by themselves. If you never set `sync.cost_gate_min_usd`, that happens whatever it costs at your embedding provider.** To be asked first, run `gbrain config set sync.cost_gate_min_usd 0`. Other waiting pages start by themselves up to $5 in all. `gbrain embed --held --dry-run` shows what waits and what it costs.
- A large Postgres brain builds a second, small vector index in the background: about 400 MB and 5 to 10 minutes per million passages. `gbrain config set search.vector_bits_index false` turns that off.
- A contact, an event or a meeting can now have two pages, yours and its own. Nothing merges them.
- `gbrain sources push` pushes the branch you are on, or nothing. A new branch has to be published once.
- If you come from a version before 0.60.897.0, read [its upgrade notes](https://github.com/garrytan/gbrain/releases/tag/v0.60.897.0) too.

### Known issues
- On Postgres, an upgrade while a backup runs can stop after a minute with `schema_lock_blocked`. Nothing is lost. Start it again when the backup is done.
- On the dashboard, today's requests and the lifetime total are too high and the error rate is too low, because session starts and resource reads count as requests. The next version repairs it.
- A podcast that was held for more than a week because of its owner's name doesn't come back by itself. Run `gbrain sources retry-held <source>` once.
- If your own page has your name in two scripts in its title, such as "Анна Примерова (Anna Example)", and your podcast's feed has only one of them, the show gets no new episodes. Add that name to the page's `aliases`. The next version repairs it.
- If `gbrain sync --working-tree` read an uncommitted draft of a page, you then save to that page through GBrain, and you drop the draft in Git, the next sync removes that save too.
- When you replaced a preference and an agent saves the old words again, both count as current.
- Only with the Rust engine:
  - On a very large brain whose agents never pause, `gbrain engine move` may refuse several times. Nothing is lost, and the old brain stays in use. Run it again in a quiet moment.
  - The move can refuse a Google source that was only ever synced, each time, and say that its folder isn't a Git repository. `gbrain sources writer claim <source> --path <folder> --admin-intent writer_claim --expected-state <state>` helps; the state is `admin_state` in `gbrain sources writer status --json`.
  - If a move stops while the brain is closed and a `pg_dump` is still reading, the old brain refuses saves until you run the move again or `gbrain engine back`.
  - Brains with large concept pages take longer to move. Afterwards lists and searches are slower for pages with many older versions that the owner couldn't read.
  - After `gbrain engine back`, a new branch without an upstream can get a `git push -u` command that names another remote than `origin`. Look at it before you run it.
  - If you restored an older copy of the brain and then run `gbrain engine back --discard`, saving of chats can be on again although you had turned it off. Check with `gbrain transcripts archive status`.
  - A note without a date counts by its first commit. So old notes that you commit for the first time all look new.
- The known issues and limits of 0.60.897.0 that aren't repaired above still apply.
