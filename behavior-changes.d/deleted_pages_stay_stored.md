---
kind: default
---
Deleted pages and archived sources now stay stored until you delete them for good. Before, the nightly run removed them 72 hours after the deletion. If you counted on that, run gbrain pages purge-deleted for deleted pages and gbrain sources purge <id> for an archived source; neither deletes anything before you confirm. gbrain delete <slug> --purge still removes one page at once. Other people and connected agents can still ask for a deleted page only for 72 hours, or as long as purge.retention_hours says. If a deleted page was private or limited to some readers, the nightly run later closes the pages gbrain made from it to others too, and restoring the page opens them again.
