---
kind: fix
---
Conversation fact extraction now keeps the sections of a page that finished before a model call failed, and the next run starts at the failed section instead of paying for the whole page again. On a page with no facts yet, those facts are visible before the page is finished; on a page that already has facts, the old ones stay until the whole page is done. The page still counts as unfinished, and doctor lists how many sections are left.
