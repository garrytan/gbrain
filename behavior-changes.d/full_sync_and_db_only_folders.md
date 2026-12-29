---
kind: fix
---
Without managed persistence, gbrain sync now also reads storage.db_only from the gbrain.yml in the source's own folder (such as brain/gbrain.yml) and adds those folders to the .gitignore at the Git root; files you add to such a folder later are no longer imported by sync, as storage.db_only always meant. Files already pushed stay in the Git history until you remove them. A full sync that can't find the last synced commit in any branch of the checkout no longer writes missing pages back to disk: it keeps them in the database only and names them. Delete the ones you removed on purpose with gbrain delete <slug>.
