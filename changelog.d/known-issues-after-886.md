**Some brains read every file once more after this update. New commits no longer wait for that.**

### Before you upgrade
- **Who it affects:** brains with managed writes that use the default schema pack, `gbrain-base-v2` (this version has a newer one), and brains that upgrade from v0.60.881.0 or older. A brain with its own schema pack that comes from v0.60.882.0 or newer isn't read again.
- **How long it takes:** 10,000 files took 2 to 3 minutes in our test. A brain with a few hundred thousand files on a server can need 15 to 20 hours in total. Sync spreads that over many runs of at most 15 minutes, and imports your new commits first in each one.

### Known issues
- **If you set `purge.retention_hours`, don't run `gbrain pages purge-deleted --yes`,** even if `gbrain doctor` proposes it. It ignores this setting, always uses 72 hours, and keeps no copy ([#14116](https://github.com/garrytan/gbrain/issues/14116)).
- **Before you purge facts:** a purge can remove more than its preview shows, with `--yes` or without. Until this is fixed, purge only when the preview says it will remove exactly 1 fact, and don't use `--yes`.
- **A page over 1 MiB that you bring back with `gbrain pages kept restore` can be missing from search.** No text is lost: `gbrain get <page>` shows it whole. To make it searchable now, save it again under a new name: `gbrain get <page> > page.md`, then `gbrain put <new-name> --file page.md`. Reported by @DaCal90 in [#13875](https://github.com/garrytan/gbrain/issues/13875).
- **Filling thin pages can drop text you wrote ([#13874](https://github.com/garrytan/gbrain/issues/13874)).** `gbrain enrich`, and the nightly step `cycle.enrich_thin` if you turned it on, replace the page with the model's reply, and lines you wrote can be missing from it. The page as it was before is in `gbrain history <page>`, unless you have pruned its history. Until this is fixed, don't run `gbrain enrich`, and turn the nightly step off with `gbrain config set cycle.enrich_thin.enabled false` (it's off unless you turned it on). Reported by @DaCal90.
- **Your agent can't read a page after marking it private.** This happens on a normal install for one person. You can still read the page with the `gbrain` command.
- **On a shared brain, someone who marks a page private can't read it any more, not even in their own source.** Until this is fixed, only the brain's owner should use the mark.
- With `particle-1`, a pasted text that claims the user confirmed it can still be saved as the user's own words (2 of 59 test texts).
- When a take isn't in its page's takes table, the next takes step still retires it. Its claim and outcome are kept, but the drift decision and the citations that refer to it are removed. This happens on renamed and unrenamed pages alike, as before.
- A connection that accepts only entries from a certain trust level can still see a less trusted entry in a page's text. No change is planned.
- A background import can pay for one file's embeddings twice. This happens if the database is away after they were paid for and also when the job records that it stopped, or when a later `gbrain sync` picks the file up.
- A page that is edited while the model reads it is judged again, and paid for again, if the edit changed the part the model reads.
- The other known issues of [v0.60.883.0](https://github.com/garrytan/gbrain/releases/tag/v0.60.883.0) also apply to this version, except #13161, #13330, #13401, #13452, #13468, #13568 and #13736, which are fixed, and the part of #13603 about `sync.exclude`. The fixes planned there for December 26 and December 30 aren't in this version.
