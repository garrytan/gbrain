---
kind: fix
---
When the ownership folder beside a brain's checkout is gone (a container whose disk is mounted exactly at the brain folder loses it at every deploy, and a cloud-sync client can delete it), the brain's own host now puts it back at its next save instead of refusing every save with recovery_required, ownership_reservation_missing. It does so only when the database says that this host owns this very folder at this path, no writer transfer is prepared, and Git still holds the last commit the brain imported and the newest one gbrain made itself. A disk set back to before that commit stays refused, and so does a folder that gbrain sources set-path replaced with another copy. Filesystems that report no birth time keep the refusal and its fix, the plain self-transfer.
