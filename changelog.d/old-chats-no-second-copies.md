**Importing your ChatGPT or Claude history no longer makes second copies of conversations an older export already put in your brain.**

<!-- behavior-change: old_chats_no_second_copies -->

### Fixed
- `gbrain connectors sync chatgpt|claude` and `gbrain transcripts ingest` of an official export now look for pages another program made from an older export, in every source of the brain. A conversation that is there whole is left as it is. One that went on gets its new messages at the end of the old page, whose notes, links and facts stay; `gbrain revert` takes that back. They never go onto a page in another source that other people could read there, or onto a page that holds other conversations too.
- When it isn't certain that an old page is the same conversation, nothing is saved and the conversation is listed for you: `gbrain connectors status <provider>` shows it with the old page, `--same <ID,ID>` leaves it there, `--as-new <ID,ID>` saves it on a page of its own as well. An old page that lacks messages in the middle is named, with how many.
- `gbrain connectors sync <provider> --dry-run` now says how many conversations are new, already there, continued and unsure.
- The daily sync and `connectors sync --background` now save conversations on a brain whose writes gbrain manages. Each save was refused there before.
