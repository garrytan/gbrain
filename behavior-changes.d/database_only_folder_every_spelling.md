---
kind: fix
---
gbrain sync now adds a .gitignore line for every folder on disk whose pages belong to a storage.db_only folder, so media/ in gbrain.yml also covers a folder named Media/, and drafts/* or drafts/** mean drafts/. Files that Git already has stay there until you take them out: gbrain sync names them, and gbrain git commit-push --untrack removes them from the next commit. A note you type by hand into such a folder afterwards reaches the brain with gbrain sync --include-gitignored. A note that you made private shortly before its folder left Git is read once more, so the page is private too.
