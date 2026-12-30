**GBrain no longer refuses your skills or rewrites captured searches because of what they say.**

### Changed
- `gbrain skills check` and `gbrain skills activate` test whether a skill works: its frontmatter, sizes, links and routing. A key in it no longer fails the check.
- A followed skill with a key in it is installed on your other machines instead of being quarantined. One that was quarantined only for this installs at the next `gbrain skills follow-dir --sync`.
- `gbrain skills share` no longer refuses a skill because it names someone the brain knows, or because the list of known names couldn't be read. It still refuses a skill that holds a key, shows the exact files first, needs `--yes`, and waits for a publisher.
- The JSON of `skills check` no longer has `privacy`, and the JSON of `skills share` no longer has `scrub`.
- Searches captured for replay are saved as you asked them, so a replay runs the same search. Capture is still off unless you turn it on. Set `eval.scrub_pii` to `true` to have emails, phone numbers, card numbers and tokens replaced, as before.
- `SECURITY.md` says that a key you saved in your own brain isn't an incident, and what to do when somebody else could read one.

<!-- behavior-change: skills_checked_as_written -->
<!-- behavior-change: eval_capture_saves_query_as_asked -->
