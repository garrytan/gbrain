---
kind: fix
---
A shared brain checkout now moves forward past files that already hold the incoming content, edited or untracked, without rewriting them. A file that differs still stops the move and is never overwritten; gbrain names each one with its next step. Once files have kept a checkout behind for 6 hours, every gbrain git commit-push and --pull adds the notice checkout_behind with a question for you, and the doctor check checkout_lagging fails, so gbrain doctor --alert exits 17 for it; after 12 hours it fails whatever the reason. Exit codes of gbrain git commit-push stay the same, except that a file removed with git rm and changed on the remote now counts as a local edit (exit 0) and no longer as a file only this machine has (exit 27).
