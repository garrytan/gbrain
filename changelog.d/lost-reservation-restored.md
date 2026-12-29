---
important: regression
---
**A brain whose disk is mounted exactly at the brain folder keeps saving after every deploy, without a command.**

### Fixed
- In a container whose persistent disk is mounted at the brain folder itself, every new container lost gbrain's small ownership folder beside it, and each save was refused with `ownership_reservation_missing` until someone ran a writer transfer. The brain's own host now puts that folder back at its next save. The same goes for a cloud-sync client that deletes it.
- It only does so when the database says that this host owns this very folder at this place, no transfer is prepared, Git still holds the last commit the brain imported and the folder holds gbrain's newest save. A disk set back to an older snapshot stays refused, and so does a folder that `gbrain sources set-path` replaced with another copy. Everything else keeps the refusal and its fix.

<!-- behavior-change: lost_reservation_restored_10260 -->
