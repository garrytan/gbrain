---
kind: fix
---
gbrain skills <word> with a word that is not one of its subcommands (index, resolve, library, pin, save-dir, saved, saves, list, and the skill loop's draft, check, activate, evolve, diff, undo and versions) now exits 2 with the list of subcommands, instead of ignoring the word and listing every skill. Plain gbrain skills, gbrain skills list and gbrain skills --json still list skills.
