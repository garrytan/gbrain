---
kind: fix
---
gbrain skills followed by a word it does not know now exits 2 with skills_subcommand_unknown instead of ignoring the word and printing the skill list, so a mistyped or not-yet-available subcommand can no longer look like it succeeded. Plain gbrain skills and gbrain skills list still print the list. New in the same release: gbrain skills draft, check and activate test a skill before it goes live.
