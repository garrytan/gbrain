**An atom with `visibility: private` stays that way until you or your agent open it.**

### Changed
- An atom that says `visibility: private` keeps it through later extractions and when its note is renamed, while its text still updates.

### To know
- When you open a private note, or take away the folder rule that limited it, atoms already made from it stay private. There is no single command to open many: ask your agent to set `visibility: world` on the atoms made from that note. New atoms follow the note as before.
- Extraction can give an atom a new title, which makes it a new page. To cover everything made from a note, set `visibility: private` on the note.

<!-- behavior-change: atom_visibility_set_by_you -->
