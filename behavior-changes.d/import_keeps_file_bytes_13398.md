---
kind: fix
---
gbrain sync and gbrain import no longer rewrite your notes. Earlier versions wrote each imported note back in gbrain's own form, which dropped comments, leading zeros, date formats, indentation and Windows line endings, even when nobody had edited the note. The brain deletes the text it had read 30 days after an import, or after 7 days when its write journal is large. To keep it longer, run gbrain config set persistence.receipt_retention_days 365 now. A command that writes the earlier texts to a new folder follows.
