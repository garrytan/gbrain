**Long pages reach the model in Claude Code, shared skills finish enrolling, and several messages now say what is wrong.**

### Fixed
- In Claude Code, a long page read with `get_page`, `fetch` or `get_chunks`, or evidence from `assemble_evidence`, reaches the model. Over 50,000 characters, Claude Code saved it to a file and showed only the path; these tools now declare a higher limit (#13137, reported with a test by @DaCal90).
- A misspelled flag written with an underscore (`--dry_runn`) fails instead of being ignored.
- `gbrain doctor` names readers it doesn't know before it lists empty groups, and the count of pages it didn't check for blocked maintenance writes says "at least N" when there may be more.
- `gbrain routing-eval` and `gbrain doctor` no longer say a skill is missing when they only found no triggers for it, and name what to check.
- Following a brain's shared skills finishes when the only skills left over need tools this host doesn't have. They stay blocked and are named in the reply (#9062).
- When the operating system refuses the writer lock addon, as Windows Smart App Control does, the message says so and no longer tells you to reinstall (#10967).
- The nightly quality probe gives its judges the date of the question, and a full sentence counts as a direct answer (#7501).

### Documentation
- The data ingestion guide says that no command runs an `IngestionSource` yet, and what to use instead (#8812). The memory trust guide says why a confirmed page can be flagged again after its file changes (#6919).

Contributed by @DaCal90, @andrew-agents-bot, @thebergerking91, @Greg-Moskalenko, @coolmanns, @MMichot, @davidfragnoli-lang, @exGeni and @MoMaddy.
