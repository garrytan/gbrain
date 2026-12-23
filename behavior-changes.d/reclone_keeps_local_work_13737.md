---
kind: breaking
exception: data-loss
---
gbrain sources reclone now refuses while the old checkout holds something a fresh clone would not have: files that are not in Git, staged content, stashes, branches or tags the remote does not have, or linked working copies. It names them and keeps the checkout. Before, it deleted them without asking. Commit and push what should stay, or move it out of the folder, then run the command again. Files Git ignores, such as .env, are still deleted with the old checkout, so copy them first.
