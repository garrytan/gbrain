---
kind: fix
---
sync.exclude now keeps a folder out however you wrote it: /private/**, ./private/** and a JSON list used to be saved without a warning and excluded nothing. If your list was written that way, new and changed files in those folders are no longer imported. Pages imported earlier stay in the brain; delete the ones you don't want with gbrain delete <slug>. gbrain config set and unset now refuse extra words. Before, set kept only the first word and unset deleted the whole value, so if you ever set a list as separate words, check it with gbrain config get sync.exclude.
