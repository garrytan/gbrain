**A backup now brings your brain back as it was, your agent gets your own private notes when you type, and what you wrote stays as you left it.**

**A restored backup is the same brain.** Pages, old versions, facts, links, dates and attachments come back, private and deleted ones too, and each source keeps what you decided about it. GBrain tells you when it makes a backup that can't be restored. If you copied, moved or cloned the brain's folder, or lost the computer it was on, a refused save now names the command that puts it right. Sign-ins, members, and connections to folders and services stay off until you set them up again.

**When you type in Claude Code or Codex, your agent now gets your own private notes that fit what you ask.** This is on by default, only in sessions GBrain knows are yours. Other people, guests and OpenClaw get what they got before. **To switch it off: `gbrain config set context.private_notes off`.** If a bot of yours types into its own Claude Code or Codex terminal, start it with `GBRAIN_SESSION_AGENT=<name>`, or GBrain takes it for you.

**Connect a service such as Circleback once, and choose which of your agents may read it.** `gbrain services` logs in and asks you before it gives an agent access. The agent gets the service's answers and never sees the login. [How to set it up](https://github.com/garrytan/gbrain/blob/master/docs/guides/connected-services.md).

**You can take back what a run over your old conversations saved.** `gbrain repair conversation-run --since <time>` shows the facts from `gbrain extract-conversation-facts` first and changes nothing until you run the command it prints. `--undo <id>` puts them back.

**Notes and facts stay as you left them.** Upkeep no longer deletes short notes or ends facts by itself. Two facts that only sound alike stay two facts. Your own text on Slack, meeting, iMessage, contact and GitHub pages stays when the source changes, and a page or chat you removed stays removed when you import it again.

**Search shows the passages that match your question,** not only the part of the page that ranked first.

**A new install also gets GSkills,** skills your agent runs when you ask, for example for research and fact checks. Leave them out with `--no-gskills`. If you already have GBrain, nothing is installed: you get one line that offers them.

**Privacy and security repairs. Upgrade soon if other people or agents use your brain.** What GBrain takes from a private page stays private, a connection gets only what its key allows, only the owner takes other readers away from a page, and a page marked `embed_skip` isn't sent to your embedding provider. Most of these began with private reports by @DaCal90, others with reports by @Barack-zero-to-one, @oakleaf, @mmakunas and @Kkkkkuro. Thank you.

**What ends on or after January 12, 2027. Nothing changes in this version.**
- GBrain stops finding facts, promises and opinions in your text by itself. [Your agent saves them](https://github.com/garrytan/gbrain/blob/master/docs/guides/facts-from-your-agent.md); everything already saved stays.
- SkillOpt and `extract_entities` go. Your agent can do both jobs.
- GBrain's own spending limits go. If you want one, set `spend.hook` to a program of your own.
- Seven System One steps go: rerank, intent, evidence, answerable, injection, recall_needed and grounding. They are off unless you switched them on.

The opt-in Rust engine does more of an agent's everyday work. PGLite and Postgres brains are not affected.

**When you upgrade:**
- Restart every running GBrain afterwards, `gbrain serve` included. An older one that keeps running still merges short notes and ends facts.
- Run `gbrain repair visibility`, look at the list, then run it again with `--apply`. It makes older facts from private pages private.
- **Do you use Postgres, with its address in `GBRAIN_DATABASE_URL`, `DATABASE_URL` or `~/.gbrain/.env`?** Then backups you made with `gbrain backup create` may hold an old local brain instead. Make a `pg_dump` now.
- If you restored a backup with an earlier version, check that read-only mirrors, Git sources and shared-skills choices are still set as you want them.
- If an upgrade stops while it builds an index on a very large Postgres brain, set `GBRAIN_DIRECT_DATABASE_URL` to the database's direct address and run `gbrain apply-migrations --yes` again.

### Known issues
- After the upgrade, upkeep reads every page's links once more. It calls no model. Until it's done, a question such as "who invested in this company" can still show people who only linked to a portfolio page. `gbrain extract --stale --catch-up` does it in one run.
- `gbrain doctor` can't see a backup you made with `pg_dump`.
- The known limits under 0.60.893.0 still apply, and so do the known issues under 0.60.891.0, except two that are repaired: `gbrain pages purge-deleted` now obeys `purge.retention_hours`, and `sync.exclude` also understands a list that is not clean JSON.
