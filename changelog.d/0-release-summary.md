**GBrain asks less before paid work, and a run you approved now goes to the end.** `gbrain embed --stale` starts without a question when the estimate is $0.50 or less (`sync.cost_gate_min_usd`), with no limit unless you set one. A paid run you started and approved is no longer stopped at 1.5 times its estimate. `--max-usd <usd>` still stops a run at your amount, and limits on nightly and automatic work are unchanged.

**GBrain's own spending limits go away in a release on or after January 12, 2027.** Every limit you set works until then. If you had set dollar limits, GBrain copies them into a small program of your own (`spend.hook`) on each machine and lists them once. Each machine counts for itself.

**A page you delete and restore is what it was, and stays that way at the next sync.**

**Facts saved with a page can be found by meaning right away, and a saved session GBrain hasn't read to the end is no longer deleted.**

**A first `gbrain init` that was stopped or refused is finished by the next one, and "Mirror this book" suggests the right skill.**

**After upgrading, restart `gbrain serve` if it runs all the time.** For OpenClaw or Pi, also run `gbrain setup openclaw` or `gbrain setup pi` again. If you come from v0.60.886.0 or older, also read "Before you upgrade" under v0.60.887.0.

### Known issues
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
