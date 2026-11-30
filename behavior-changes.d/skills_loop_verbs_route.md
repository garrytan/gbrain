---
kind: fix
---
gbrain skills check, draft and activate are new subcommands, and the planned skill-loop verbs (evolve, diff, undo, versions, retire, candidates, follow-dir, personal-source, share) now exit 2 with skills_subcommand_unavailable. Before, each of these words was ignored and gbrain skills printed the skill list, so a call meant for a newer gbrain could look like it succeeded. Plain gbrain skills and gbrain skills list still print the list.
