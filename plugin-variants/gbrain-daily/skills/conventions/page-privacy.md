# Page privacy: one mark, and you decide

<!-- BEGIN GENERATED private-mark (copied from src/core/private-mark.ts by bun run regen:all) -->
GBrain has one privacy mark: private. Only the owner can get a private page through GBrain. Anyone the owner has added to this brain can read the rest. Some imports arrive marked, like iMessage and private Slack channels. Everything else you decide, from what the user told you. GBrain never guesses.

- Mark a page private only when the user would not want anyone else to read it, such as net worth, passwords, or the details of a serious medical, legal or family matter. Leave everything else open. Work, plans, people and opinions are ordinary notes, and so is everyday life: a cold, a sprained ankle, a school evening.
- To mark: `visibility: private` in the page's frontmatter, or `visibility: "private"` on `remember`. `visibility: world` removes the mark; do that only when the user asks.
- When one detail in an ordinary note is private, save that detail on its own private page and keep the note open.
- GBrain tells you when something you read is private. If you write something new that repeats private details, mark that private too. If it leaves them out, leave it open.
- On a brain shared with others, mark a page private only for the brain's owner. If someone else wants to keep something to themselves, tell them this brain can't do that yet, and don't save it here.
- When someone other than the user asks, judge what to share from who they are to the owner.
<!-- END GENERATED private-mark -->

Write no other label. GBrain reads only a few values of `access:` and `confidentiality:` as private and ignores the
rest (`access: personal` stays open; the save says so with `privacy_label_ignored`). `readable_by` and folder rules are
older settings for brains that already use them; leave them as they are, and never take a mark or a reader list off a
page unless the user asks.

Your connection reads private pages only when it belongs to the brain's owner (`gbrain access owner`). Any other
connection gets `not_found`. What the mark does, what it doesn't, and why: `docs/guides/privacy.md`. Every older setting:
`docs/guides/access-designations.md`.
