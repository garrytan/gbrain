**Updating a Git checkout no longer overwrites a file that `.gitignore` covers.** `gbrain sync`, `gbrain git commit-push`, `gbrain sources refresh` and `gbrain upgrade` of a source clone now stop, name the file and ask you to move or rename it.

**Model calls with tools work again with a spending hook or limit, and in agent jobs.** Since v0.60.889.0 they could fail before anything was sent. A job that died on this can be run again with `gbrain jobs retry <id>`.

**Facts you confirm or save with `remember` now stay when the page they came from changes, is deleted or is purged.** Facts removed before don't come back on their own.

**The 72-hour cleanup leaves a file you put back from Git, and a purge you took back stays taken back when you restore an older backup.** A fact also stays with the name it was saved for, when another name looks like it.

**A search that mentions a photo or screenshot finds your text pages again.** New: `gbrain pages move` moves pages to another source with everything that belongs to them.

**Before you upgrade:** restart `gbrain serve` if it runs all the time. If you use `gbrain serve --stdio-member <id>` or set `mcp.stdio_member`, that member has to be enabled, or every call except `whoami` is refused.

### Known issues
- **The restore `gbrain doctor` prints for lost facts or takes can also undo the last change on other pages** and end the facts added there ([#14574](https://github.com/garrytan/gbrain/issues/14574)). Look at the preview first, and don't apply it if it lists a page where nothing was lost.
- Some facts read from a Slack day or a meeting stay lost when the old text comes back ([#14572](https://github.com/garrytan/gbrain/issues/14572)).
- **GBrain's cost figures are estimates from its own price table. Your provider's bill is what counts.** For Chinese, Japanese and Korean text, some dream steps count too few tokens before a call ([#12678](https://github.com/garrytan/gbrain/issues/12678)).
- **If you set `purge.retention_hours`, don't run `gbrain pages purge-deleted --yes`,** even if `gbrain doctor` proposes it. It ignores this setting, always uses 72 hours, and keeps no copy ([#14116](https://github.com/garrytan/gbrain/issues/14116)).
- **Filling thin pages can drop text you wrote ([#13874](https://github.com/garrytan/gbrain/issues/13874)).** `gbrain enrich`, and the nightly step `cycle.enrich_thin` if you turned it on, replace the page with the model's reply, and lines you wrote can be missing from it. The page as it was before is in `gbrain history <page>`, unless you have pruned its history. Until this is fixed, don't run `gbrain enrich`, and turn the nightly step off with `gbrain config set cycle.enrich_thin.enabled false` (it's off unless you turned it on). Reported by @DaCal90.
- **Your agent can't read a page after marking it private.** This happens on a normal install for one person. You can still read the page with the `gbrain` command.
- **On a shared brain, someone who marks a page private can't read it any more, not even in their own source.** Until this is fixed, only the brain's owner should use the mark.
- With `particle-1`, a pasted text that claims the user confirmed it can still be saved as the user's own words (2 of 59 test texts).
- When a take isn't in its page's takes table, the next takes step still retires it. Its claim and outcome are kept, but the drift decision and the citations that refer to it are removed. This happens on renamed and unrenamed pages alike, as before.
- A connection that accepts only entries from a certain trust level can still see a less trusted entry in a page's text. No change is planned.
- A background import can pay for one file's embeddings twice. This happens if the database is away after they were paid for and also when the job records that it stopped, or when a later `gbrain sync` picks the file up.
- A page that is edited while the model reads it is judged again, and paid for again, if the edit changed the part the model reads.
- The other known issues of [v0.60.883.0](https://github.com/garrytan/gbrain/releases/tag/v0.60.883.0) also apply to this version. Fixed since then: #13161, #13330, #13401, #13452, #13468, #13501, #13568, #13736, the purge preview that could show less than a purge removes, and the part of #13603 about `sync.exclude`. The nightly cleanup now keeps a copy of each page it erases (`gbrain pages kept`). The fixes planned there for December 26 and December 30 aren't in this version.
