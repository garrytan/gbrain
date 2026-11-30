**An installed skill can say which `gbrain propose` jobs it does, and `gbrain propose` names it for those jobs.**

### Added
- `gbrain_jobs` in SKILL.md front matter (and on an adapter's `--from-json` catalog entry, the same shape gskills' registry uses): `[{signal, job, requires, est_minutes_per_unit?, install?}]`. It is read only through the bounded front matter reader, which keeps at most 16 entries, one per signal, a job line of at most 80 characters with escape, control and bidi characters removed, `requires` from gmail, calendar and transcripts, and minutes above 0 and at most 600. `install` is accepted and never kept or shown.
- The skill index carries the jobs (index meta, the catalog hash, and `declared_jobs` in the build receipt); a catalog whose skills declare none keeps its old catalog hash, so nothing rebuilds for it. `readDeclaredJobs` in the skill resolver library reads them back, never from an ineligible or deprecated skill, never an owner-only skill for anyone else, and never from a names-only catalog (a cloned repository's skills).
- `gbrain propose`, `gbrain onboard --propose` and `propose_jobs` name a skill that declares a job, and whose requirements the brain meets (a synced Google source reading mail or calendar, or one of the owner's archived conversations), ahead of the word match, with its job line in `handled_by.declared`. Its own minutes show as "the skill's own figure: about N minutes each, estimated" beside gbrain's estimate and never change the ranking.
- An entry naming a signal gbrain does not know is ignored, listed in `skill_jobs_ignored` with a one-line `propose_skill_jobs_ignored` notice, and shown by `gbrain skills check` as a `skill_jobs_unknown_signal` row (`skill_jobs_invalid` for an entry it had to leave out).

### Fixed
- The conversation signals read a day's pages in part order as numbers, so part 10 follows part 9, and a paste carries from one page to the next only between consecutive parts of one day.
- A paste the archive split across pages now counts toward `repasted_context`: it is fingerprinted as it is read and matches the same paste read whole.
- When the archive read stopped at its size limit and a conversation signal found nothing, the result lists it in `quiet_capped` and the listing says the read may have missed some, instead of a plain "nothing found".
- The job offered at session start reuses the ranking `gbrain propose` and `gbrain onboard --propose` already computed, instead of reading the archive a second time when more than five jobs were found.
- The `propose_jobs` MCP description names all seven jobs.

<!-- behavior-change: propose_skill_jobs_gst4184 -->
