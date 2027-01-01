---
important: data-loss
---
**A sync no longer deletes or writes over a page that you wrote yourself about a contact, event or meeting.**

### Fixed
- **Your page stays.** A page of your own that has the id of a contact, calendar event or meeting in its header could be taken for the one the sync had made. The next change at the service was then written on it, or it was deleted, file and all, when the item changed its name or was deleted there. No message said so. Now the oldest saved version of a page tells who made it. If GBrain isn't sure that a sync did, it leaves the page alone and gives the item a page beside it. A line you copied from the contact's page into your own doesn't make yours the contact's. This holds for Google, Apple Contacts and Meetings, on PGLite, PostgreSQL and the Rust engine.
- **Notes in a GitHub folder stay.** A sync of a GitHub source deleted every page below `gh/` that it hadn't made itself, such as `gh/acme-example/app/my-notes.md` or `2026.md`. It only deletes pages of issues, pull requests and repositories now.
- **Your lines stay after `gbrain pages kept restore`.** The page came back without its older versions, so the next sync took your lines for the service's text and dropped them. The older versions come back now, except those of a page over 1 MiB. A page that you bring back under another name (`--to`) is yours from then on: no sync writes on it or deletes it. Its header then has `was_google_contact_id` in place of `google_contact_id`, and the same goes for events, mail, meetings and Apple contacts. Once the contact has another page, the old name is refused and you choose another, because the next sync would take the page for the contact's old one and delete it.
- **A page with your notes stays when its contact has another page.** You could delete a contact's page, and restore it after the contact had got a page under a new name. What you then wrote on it went with it at the next sync. It stays now if the other page lacks any of your lines. This holds for events, mail and meetings too.
- **The item's page is as private as yours.** If your page about it is private, the one beside it is too, and stays so. If you purge that one, it stays out while your own page stays. When you put a sender on the private list, a page of your own with that mail becomes private and keeps its text.
- **Nothing old goes onto your Apple cards.** With `apple_contacts.enrich` on, an address that Google's sync once wrote on your own page could be added to the person's card, though Google no longer has it. Only the contact's own page counts for that now.
- **Your notes about a mail thread stay on your page.** If your own page with the type `email` had the thread's id, its notes were copied onto the thread's page too.
- **On the Rust engine a contact comes in once its name is free.** It stayed out for good after you deleted or renamed your own page of the same name.
- **This also holds on a Rust brain that was never moved.** Its first sync gives up a page of yours that an earlier version wrote on. After a restored backup it knows its contacts' pages again, and a contact gets no second one.

### Since when
- Google contacts and events, and GitHub: since GBrain has these sources.
- Meetings: since 0.60.548.0. Apple Contacts: since 0.60.751.0.
- `gbrain pages kept restore`: since 0.60.887.0. The Rust engine: since 0.60.896.0.

### If a page or a line of yours is missing
- Deleted less than 72 hours ago: `gbrain restore <page>`, or `restore_page` for your agent.
- Deleted earlier, by 0.60.887.0 or later: `gbrain pages kept` lists the copies, and `gbrain pages kept restore <id>` brings one back.
- Still there, but with the service's text or without your line: `gbrain history <page>` lists its versions, and `gbrain revert <page> <version>` goes back to one.
- If the page had a file in Git, its earlier text is also in that history.

### Good to know
- A contact, event or meeting can have two pages now, yours and its own. Nothing merges them.
- A copy of a contact's, event's, mail or meeting page that keeps the code at the end of its file name, such as `-02b7d881`, still counts as the sync's, in whatever folder it is, and goes with the next change. Give your copy another name.
- A page of yours that an earlier version wrote on keeps that text until you revert it. It gets nothing new, and the item gets its own page with its next change.
- GBrain can't tell who made the page of a contact or event once older versions of it are gone, after `gbrain pages prune-history` or several commits between two syncs. Such a page stays as it is, and the item gets another one, once.
- If you renamed the page of a meeting or a mail thread before 0.60.139.0, it may count as yours. It stays, and a new one comes beside it.

Contributed by @DaCal90

<!-- behavior-change: sync_keeps_your_own_pages -->
