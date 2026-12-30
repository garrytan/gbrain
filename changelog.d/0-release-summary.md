**A key you type into GBrain is now the key it uses, facts and files you saved stay in more cases, and your agent gets its first help faster on large brains.**

**The key you type goes first.** Save an OpenAI, Anthropic, Gemini or Voyage key on the dashboard's Credentials page, and GBrain uses it from the next call, even when the server has a key of its own. Before, the typed key was saved and then ignored. GBrain asks the provider first: a key it doesn't accept isn't saved, and the one in use stays. Remove your key and the server's own is used again. **Type a key you saved earlier once more to make it go first.** Saved Exa and GitHub keys work now too, once you switch them on. [How keys work](https://github.com/garrytan/gbrain/blob/master/docs/guides/credential-vault.md#keys-gbrain-itself-uses).

**What you saved stays, and stays as you wrote it.**
- Two things you told GBrain both stay when they only sound alike. A fact ends when you correct it, and the corrected fact no longer gets lost when its page is saved.
- A page field with a very long number, such as the ID of a post, keeps every digit. Before, it was rounded when the page was read or saved.
- Purging a page no longer deletes the only copy of a file that came from your notes folder. The answer names every file it kept.
- After you copy or move a brain's folder, an older copy no longer puts its text over newer text.
- A Claude Code session file stays until what you typed after a slash command, such as `/note`, has been read. Before, it could be deleted unread.
- Importing an image no longer replaces the page of a note with nearly the same name.

**Your agent starts with what it needs, sooner.** On a large Postgres brain with many sources, the first help in a session comes in about a second, also after a quiet spell. In a long session your agent gets each page and fact once, again after a compaction, and again when someone changed the page. In Claude Code and Codex it can now read long pages, and who links to a busy page, instead of a file name.

**On a new brain only you use, your own agent finds what you marked private.** On a brain you already have, nothing opens by itself: run `gbrain setup claude-code --as-owner` or `gbrain setup codex --as-owner` if you want that. [When to mark something private](https://github.com/garrytan/gbrain/blob/master/docs/guides/privacy.md).

**GBrain no longer judges your text.** A page that quotes an error page or a CAPTCHA notice stays in search. A household record with a phone or account number is saved. A skill isn't refused on your own machines because of what it says. A label GBrain doesn't know no longer brings a warning.

**Your saves no longer wait for a repair.** Repairs and the nightly dream let a page you save go through much sooner. `gbrain repair open-facts` now also works on pages with hundreds of facts, and the facts it opened stay open.

**`gbrain doctor` warns about what's really wrong.** A working job is no longer called stalled, and two warnings nobody could clear are gone. `gbrain embed` stops when your provider doesn't answer, and `gbrain connectors sync` reports a refused run as a failure.

**Calendar and timeline.** Short calendar entries reach your timeline once they are over, and pages dated in the future no longer upset what counts as recent.

**Your agent is offered the right skill more often** for everyday requests such as "remind me to" or "did I ever reply to". In OpenClaw, the same question in a new conversation finds its skill again.

**Security and privacy repairs. Upgrade soon if your brain is kept in a Git remote or other people use it.** When the history of a brain's Git remote was replaced, GBrain sends nothing there until you decide, and gives you the command for each way on. Folders you keep out of Git stay out, and a repository you took back from GBrain is no longer pushed. A fact you forgot stays out of answers, also in older pieces of a page. Many of these repairs, and many of those above, began with reports by @DaCal90. Reports or code also came from @Barack-zero-to-one, @warren-commits, @thebergerking91, @Masashi-Ono0611, @ydobon88, @joelsartain, @Kkkkkuro, @knicolov and others named below. Thank you.

**What ends on or after January 12, 2027. Nothing changes in this version.**
- GBrain stops finding facts, promises and opinions in your text by itself. [Your agent saves them](https://github.com/garrytan/gbrain/blob/master/docs/guides/facts-from-your-agent.md); everything already saved stays.
- SkillOpt and `extract_entities` go. Your agent can do both jobs.
- GBrain's own spending limits go. If you want one, set `spend.hook` to a program of your own.
- Seven System One steps go: rerank, intent, evidence, answerable, injection, recall_needed and grounding. They are off unless you switched them on.

The opt-in Rust engine can now take over a brain and give it back. PGLite and Postgres brains are not affected.

**When you upgrade:**
- Restart every running GBrain afterwards, `gbrain serve` included. There is no database migration.
- If you use OpenClaw, run `gbrain setup openclaw` again with the flags you installed with, then restart the gateway once.
- An Exa or GitHub key you saved earlier stays off until you run `gbrain creds use exa on` or `gbrain creds use github on`. Each GitHub source also needs its own yes: `gbrain creds use github on --source <id>`.
- **Did you publish a page about a trip or a booking with `gbrain publish`?** Open it and look for booking codes. The command promised to remove them and missed some. It now leaves the text as it is and says so.
- `gbrain quarantine list` shows pages an older version hid because of what they quote. `gbrain quarantine clear <slug>` brings one back.
- If `gbrain doctor` told you about lost facts and the preview of `gbrain repair generations` was empty, run it once more. It finds more of them now.
- If you opened facts with `gbrain repair open-facts` and they closed again, preview and apply that repair once more.
- `gbrain chronicle-backfill` brings in the short calendar entries that were skipped. It also queues older meetings, which a model reads, so run it with `--dry-run` first.

### Known issues
- **A long number that an earlier version already rounded isn't put back by the update.** If the page's file still has the right digits, GBrain keeps them when the page is saved; the page itself shows them after it's imported from its file again. If the file has the rounded number too, correct it there by hand.
- What you typed after a slash command in a Claude Code session from before December 7, 2026 may be gone if an earlier version read that session on or after that day and you had no conversation archive.
- A file that an earlier version deleted from the file storage when you purged its page doesn't come back. `gbrain doctor` now names pointers in your notes folder that lead to nothing, so you can put the originals back from a backup.
- Only for brains moved to the opt-in Rust engine: after `gbrain engine back`, a push can send commits again that somebody had taken out of the Git remote's history. If you removed something from there, don't move back until a later version says this is repaired.
- `gbrain doctor` can't see a backup you made with `pg_dump`.
- The known limits under 0.60.893.0 still apply, and so do the known issues under 0.60.891.0, except the ones repaired in 0.60.895.0 and one repaired here: your own agent can read a page you marked private, once it's set up as described above.
