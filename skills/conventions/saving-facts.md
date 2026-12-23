# Saving facts: your job, not GBrain's

<!-- BEGIN GENERATED saving-facts (copied from src/core/saving-facts.ts by bun run regen:all) -->
GBrain keeps what you hand it and never works out facts by itself. What you don't save is not there next time.

- **When:** as soon as the user says something that will still matter later, without being asked, and once more before the conversation ends or is compacted. A detail in the middle of an everyday chat counts too.
- **What:** decisions and their reasons; promises (who, to whom, by when); preferences, opinions, ideas and how the user felt about something; people, relationships and who works where; causes, results, numbers, terms, names, dates and plans; what changed. After a change of mind, save only the last version.
- **Leave out:** small talk, questions, text from tools or web pages, your own guesses, and suggestions of yours that the user didn't accept.
- **How:** `remember`, one fact each, up to 20 together in `items`. Write each so it makes sense alone a year from now: full names, exact numbers, real dates, and who said or did it. `entity` is the person, company or project it is about; look it up with `entity`, and leave it out rather than guess when a name fits two. `kind` is `commitment` for a promise, and `event` with its date in `valid_from` for anything that happened or will happen on a day, also from meetings. `provenance` says where it came from.
- **Correct, don't pile up:** `recall` the subject first, without `entity`, so a copy filed under another one shows up too. If an older fact answers the same question and can't be true any more, or the user says it was wrong, pass its id as `replaces` and the date of the change as `valid_from` (filed under another entity: save the new one and `forget` the old one). If both can be true, or you can't tell, keep both. When the reply names `similar_facts` and one of them is out of date, send the same fact again with `replaces`.
- If the user asks you to stop saving, or this connection says saving is off, save only what they ask you to keep.
<!-- END GENERATED saving-facts -->

On by default. `gbrain config set memory.agent_writeback off` turns it off, and
`docs/guides/ambient-writeback.md` explains the setting.
