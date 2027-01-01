---
kind: fix
---
Renaming a note's file to a name with square brackets or a control character (Offer [final].md) no longer deletes its page on the next sync. Files with such names are still not imported: the page stays as it was last imported, and each sync names the file. Rename it without those characters to bring later edits in. A page deleted this way earlier can be restored for 72 hours with gbrain restore.
