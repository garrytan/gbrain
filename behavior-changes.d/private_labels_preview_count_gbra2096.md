---
kind: fix
---
gbrain repair private-labels now applies the remote read rules in full when its preview counts the pages a window affects besides the listed ones (details.dependents), so a preview can count more pages than before. A preview you approved before this release may refuse to apply with preview_changed: run the preview again and use its new hash. When the database login cannot read every row the count needs (a missing SELECT grant or a row-level security policy on pages, links, slug_aliases, slug_rename_history or config), the preview and the apply now refuse with permission_denied and change nothing; run the command with the login that owns the gbrain tables.
