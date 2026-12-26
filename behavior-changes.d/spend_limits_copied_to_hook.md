---
kind: action
---
If you had set dollar limits in GBrain, or a daily budget for a guest, the first command on each machine copies them into a small example program (~/.gbrain/spend-limits.mjs, amounts in spend-limits.json) and sets it as spend.hook, which GBrain asks before every paid model call. Each machine counts for itself, so $10 on three machines can become $30. The program is unsupported and yours to change. GBrain's built-in limits still work beside it, and a release on or after 2027-01-12 removes them, so check the amounts now. A program you had already set as spend.hook stays as it is. Remove the example with gbrain config unset spend.hook. Without such limits nothing changes.
