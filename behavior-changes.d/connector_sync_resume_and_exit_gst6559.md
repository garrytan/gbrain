---
kind: fix
---
Connector sync now resumes an unfinished full repair for the same provider and source, including on scheduled runs. Exit 11 means the run made progress and reached a limit. Run the printed resume command to continue. Errors and stops without progress now exit 1. If the budget runs out before the first fetch, raise the request or time limit, or use --cancel-repair to return to incremental sync without removing imported conversations.
