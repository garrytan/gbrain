**`gbrain people candidates` lists the people your chats keep mentioning who have no page yet, and `gbrain people promote` makes a private page for one you approve and moves their facts onto it (#9906).**

### Added
- `gbrain people candidates` lists names, first names and relationships ("my sister") that your chat facts mention in at least 3 conversations, 5 facts and 7 days, with the evidence, any page that already has the name, and a digest. It is free and only reads.
- `gbrain people promote <candidate> --dry-run` previews the page and the facts it would move; `--expect <digest>` then does exactly that. A page built from private chat facts is private and stays in the database, never in git. `--into` adds the facts to a page you already have; `--alias` adds names only when you pass them. Facts marked world and lines the assistant said never move onto a private page.
- `gbrain people undo <receipt>` moves the facts back, removes the aliases it added and deletes a page it created if nothing changed it since. `gbrain people reject` hides a name that is not a person; `gbrain people hold` marks a name two people share, which then moves only with `--facts`.
- Only the brain's owner can run these, at a shell on the brain host; MCP callers, remote CLIs and member launchers are refused. A purge or withdrawal of a moved fact clears the receipt and its label.
- An optional nightly step, `synthesize_people`, labels each candidate with a small model (person, public figure, service contact, assistant, not a person). It is off until `gbrain config set cycle.synthesize_people.enabled true`, which shows which provider and model would receive the facts and records consent to exactly that; it spends at most $0.25 a day by default.
- `gbrain doctor` reports `people_promotions_pending` when a promote stopped before it finished.
- Migration v347 adds the `people_promotion_receipts` and `people_candidate_labels` tables, readable only by the brain's own database role.

Guide: docs/guides/people-from-chats.md.

<!-- public-surface: no-behavior-change: adds the people command, its config keys and a doctor check; no existing command, flag, key or exit code changes -->
