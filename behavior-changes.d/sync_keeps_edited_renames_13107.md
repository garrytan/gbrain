---
kind: fix
---
gbrain sync on a managed brain no longer treats many files renamed and edited in one commit as a mass deletion. Each page moves to its new name with its edits, links and facts. Before, the old pages could stay beside new copies, or the edits could be left out. A real mass deletion is still withheld until you decide, now also when new files arrive in the same sync or a later one; before, those new files could let the deletions through without a word.
