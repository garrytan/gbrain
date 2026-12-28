---
important: data-loss
---
**Going back to an older version of a Google page no longer turns old connector text into your notes, and three other mix-ups between pages, facts and saved sessions are fixed.**

### Fixed
- After `gbrain revert` on the page of an email thread, event or contact, the next change of the item put text the provider had since replaced or deleted under "Notes added to this page". Now only what somebody wrote goes there, also when that is a correction back to an earlier text. Going back to a version saved before this update can still put old text there. Notes already added this way stay until you take them out.
- When a contact is deleted and another one has the same name, the other one gets a page of its own. It used to take over the hidden page: its tags, and without managed writes also the notes on it. This applies to Google and Apple contacts. If it is the same person with a new contact, copy your notes over from the hidden page before it expires; the sync names the command.
- `gbrain repair generations --since` and doctor find a lost fact again when the page holds the same words for another time, such as "Lives in Lisbon" from an earlier stay, or last month's "Paid the rent". That includes a fact that had been replaced with `remember` and was told again. `gbrain recall` shows the latest of them.
- Atom extraction goes on in a long saved session where the last run stopped, also when that was in the middle of it. It used to read the first 50,000 characters every night. If more than that waits, what was left before included, it reads the newest 50,000, as it does for pages.
- When an item stays out because a page of its name was purged by an earlier version, the sync says that it can't tell whether this is the same one. The line also names both commands that let it in: `gbrain pages unpurge`, then the sync that reads it again. If the purged one is still there, it comes back too; purge its page again.

Contributed by @DaCal90, who found and described all five.
