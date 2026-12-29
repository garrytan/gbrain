---
kind: default
---
gbrain pages purge-deleted without --older-than, the purge_deleted_pages operation without older_than_hours, gbrain doctor's embedding_state check and gbrain pages unsearchable now use purge.retention_hours instead of a fixed 72 hours. If you never set it, nothing changes. If you set it higher, doctor no longer proposes to purge pages you wanted to keep, and the purge no longer removes them. To purge earlier, name the age: gbrain pages purge-deleted --older-than 72h.
