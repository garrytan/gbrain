---
kind: fix
---
When the history of a brain's Git remote was replaced (a force-push, a rewind or a deleted branch), gbrain no longer merges or pushes this machine's older history back. Saves go on and nothing is lost, but their Git backups wait as upstream_rewritten until you decide. gbrain sync status and gbrain doctor give the command for each way on: take over the new history and keep what was saved here since, or put the old history back. If you point a checkout at a new, empty repository under the same remote name, run the printed git push once.
