**Large pages no longer lock themselves after an append or edit, entity extraction writes to the page that is live, and sync drops text you discarded.**

<!-- behavior-change: sync_discarded_working_tree_12483 -->

### Fixed
- `append_page` and `edit_page` on a page over 1 MiB could store text that its own file does not read back to (an append ending with a newline, a deleted first or last paragraph, a `---` line before a History heading). Every later write to that page then refused with `source_changed`. These writes now store what the file reads back to, and pages already stuck this way accept writes again without a repair. A page whose file someone edited by hand still refuses, and the edit is kept. (#12500)
- `extract_entities` followed an old rename away from the page that now holds the entity's name, and could bring a deleted page back as a stub. The live page at that name now wins, and a rename is followed only to a live page. (#12532)
- `gbrain sync` on a classic source kept the text of uncommitted edits, deletions and new files after they were discarded. The next sync now restores the committed text, brings back the page of a restored file, moves the page of a discarded rename back with its history, and soft-deletes the page of a removed untracked file. A page that was there before its uncommitted file was imported is kept (gbrain wrote that file: `put_page`, a `sync --full` re-export, a saved idea), and another checkout of the source never deletes the first one's pages. Files under a Git content filter (git-crypt, LFS) are not tracked this way. (#12483)
