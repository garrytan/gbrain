---
kind: fix
---
gbrain dedupe auto --apply now links cross-source C2 person pairs that share an exclusive email or phone and differ only by transliteration, spelling, or an explicitly recorded former or maiden surname, while keeping unrelated full names and assistant-email collisions held. Same-source C7 collapse now routes tokenized role or household mailboxes, corporate team aliases paired with distinct personal mailboxes on the same domain, and shared organization or release GitHub accounts to C6 instead of merging distinct people. On --db-only brains, non-git directories, and brains with sync.write_through off, C7 collapses and undos write only to the database and never rewrite Markdown files on disk.
