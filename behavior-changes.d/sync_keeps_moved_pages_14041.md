---
kind: fix
---
A managed sync that withheld deletions now keeps the old pages of files that moved, also once fewer are left than the delete limits allow. Before, joining most of them with gbrain repair moved-pages, or stopping that repair halfway, let the next sync delete the rest with the links and history only they held, without a word. The sync output and gbrain sync status name the kept pages and the repair (`deletes_withheld.trip` is `moved_files`; `moved` counts the moved files among a set a limit withheld). Every other deletion goes through as before. The kept pages go when they are joined, deleted with gbrain delete, or let go with GBRAIN_ALLOW_MASS_RECONCILE=1. A brain without a withheld record is unchanged.
