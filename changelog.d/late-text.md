---
important: data-loss
---
**What you type into a note while gbrain is replacing its file is no longer lost.**

### Fixed
- An editor or a script can write into a note's file in the very moment in which gbrain replaces or deletes it: for an agent's save, a sync, a delete, a repair, a merge of duplicate pages, a connector's update or a Git pull. That text went into the old file and was gone. gbrain now keeps the old file until nobody writes into it any more, and brings the text back: added lines follow at the end of the note, and a note you rewrote wins over what gbrain had just saved, which stays in the note's history.
- Where it can't be brought back by itself, because the note was changed again or deleted meanwhile, the text is kept in gbrain's private folder and never thrown away. Each save and each sync of that source say so until you dealt with it, and `gbrain doctor` names the place and what to do.
- A brain on the rust-next engine gets the same for a note that `gbrain frontmatter` corrected: its next `gbrain sync` brings the text back, or says that it is kept.
- `gbrain frontmatter generate --fix` leaves a note that isn't UTF-8 as it is and names it. It rewrote such a note before and lost its accented letters.

This was found by testing, not on a real brain. It applies to macOS and Linux; on Windows files are replaced as before. Contributed by @DaCal90, who found steps that still lost such text while this was being built.
