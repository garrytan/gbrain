---
kind: add
---
You can get back the text an older version of gbrain changed in your notes. gbrain repair import-originals --source <id> lists the notes that differ from the text an import had read, and --out <new-folder> writes the earlier texts to a new folder without changing any note. The brain keeps those texts for 30 days after an import, or for 7 days when its write journal is large. To keep them longer, run gbrain config set persistence.receipt_retention_days 365 now.
