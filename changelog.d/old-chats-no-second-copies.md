**Importing your ChatGPT or Claude history no longer makes second copies of conversations an older export already put in your brain.**

<!-- behavior-change: old_chats_no_second_copies -->

### Fixed
- `gbrain connectors sync chatgpt|claude` and `gbrain transcripts ingest` of an official export now look for pages another program made from an older export, in every source of the brain. A conversation that is there whole is not saved again. Of one that went on, or whose page lacks some of it, only the missing messages are saved, on a page of their own that points to the older one. The older page is never changed. Contributed by @DaCal90.
- When it isn't certain that an older page is the same conversation, nothing is saved and the conversation is listed for you: `gbrain connectors status <provider>` shows it with the older page, `--same <ID,ID>` leaves it there, `--as-new <ID,ID>` saves the whole conversation as well.
- `gbrain connectors sync <provider> --dry-run` now says how many conversations are new, already there, continued and unsure.
- A conversation with a purged page now stays out also when that page was made by another program or is in another source. The run names the page and how to let the conversation back in.
- The daily sync and `connectors sync --background` now save conversations on a brain whose writes gbrain manages. Each save was refused there before.
