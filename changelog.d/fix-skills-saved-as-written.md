**GBrain no longer refuses or rewrites skills, captured searches and library manifests because of what they say.**

### Changed
- `gbrain skills check` and `gbrain skills activate` test whether a skill works: its frontmatter, sizes, links and routing. A key in the skill or in its example requests no longer fails the check.
- A followed skill revision with a key in it is installed on your other machines instead of being quarantined. One that was quarantined only for this installs at the next `gbrain skills follow-dir --sync`.
- `gbrain skills share` proposes and publishes a skill as written. It no longer refuses because the skill names someone the brain knows, or because the list of known names couldn't be read. `--dry-run` still shows the exact files first, `--yes` is still needed, and a publisher still approves the exact bytes.
- The JSON of `skills check` no longer has `privacy`, and the JSON of `skills share` no longer has `scrub`.
- The skill optimizer keeps its memory (`skillopt/opt-memory.jsonl`) and its proposed scripts as written. It used to blank emails, phone numbers, home paths and keys there and to drop entries. Its check for dropped or reversed safety rules is unchanged.
- Searches captured for replay are saved as you asked them, so a replay runs the same search. Capture itself is still opt-in. Before, emails, phone numbers, card numbers and tokens were replaced first, and the original wasn't kept. Set `eval.scrub_pii` to `true` if you want that.
- A reference library's manifest is no longer refused because a title or note looks like a key. Host paths and signed URLs are still refused, because they don't work on another machine.
- The bundled skills for voice notes, meetings, conversation archives, first imports, bulk imports and two-tier extraction keep what was said. They no longer tell an agent to mask keys, ID numbers or contact details, to hold back items that mention a diagnosis or a settlement, or to ask again before the model you set up reads them. Contacts, folders and sources you exclude still never reach a model.
- The voice agent recipe passes phone numbers and email addresses from your notes to your own agent, which reads one out when you ask for it. The Twilio recipe still removes them, because there a stranger may be calling.
- `SECURITY.md` says that a key you saved in your own brain isn't an incident, and tells you what to do when somebody else could read one.

Path, size, symlink and text-only checks are unchanged, and so is the refusal to share into an owner-only source.

<!-- behavior-change: skills_checked_as_written -->
<!-- behavior-change: eval_capture_saves_query_as_asked -->
