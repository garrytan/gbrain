---
kind: fix
---
gbrain git commit-push and its --pull, gbrain sources pull, gbrain sources git-reconcile and autopilot now merge local uncommitted edits with the incoming version of the same files when a checkout has been behind for an hour and every file in the way merges cleanly. The edits stay uncommitted and are not published. Each run names the files (merged_edits in JSON), and the versions from before are kept for 7 days under refs/gbrain/backup/merged-<time>-<id>. Until now such a checkout stayed behind, and the run said so. With a conflict or any other kind of file in the way, nothing changes, as before. The checkout_behind question now covers only files that do not merge.
