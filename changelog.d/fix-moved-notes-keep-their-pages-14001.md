### Fixed

- **Sync could delete the page of a note you only moved, on a brain that manages its checkout.** It happened when you synced uncommitted edits with `--working-tree`, undid them, and then moved the notes: another moved note could get the page, and the note's own page was deleted. If another note had the same text, the automatic purge removed that page 72 hours later, with its history. Sync now checks the whole set of moved notes before it deletes a page, so a note that only moved keeps its page. (#14001)
  - Pages that an earlier version deleted this way aren't restored on their own. While the 72 hours last, `gbrain restore <page> --source-id <source> --force` brings one back. If it says the file is gone from the checkout, use the `--detach` command it prints.
