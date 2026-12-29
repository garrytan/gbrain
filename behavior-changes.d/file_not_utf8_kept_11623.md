---
kind: breaking
exception: data-loss
---
gbrain no longer rewrites a page's file that is not UTF-8 text (usually a note an editor saved as Windows-1252 or Latin-1). Before, the next tag, fact, timeline entry, take or append replaced every letter it couldn't read with U+FFFD in the file. Now a brain with managed persistence refuses such a write with source_changed, reason file_not_utf8, and saves nothing; other brains keep the change in the database where that write allows it and skip the file. When you see file_not_utf8, ask the user to save the file as UTF-8 in their editor, run gbrain sync --source <source>, then send the write again with a new request_id. Sync still indexes the file. Letters an earlier version already replaced are not restored; if the source is a Git checkout, the original bytes are in its history.
