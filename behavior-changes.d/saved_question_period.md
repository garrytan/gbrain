---
kind: action
---
If you have saved questions (gbrain questions) about a period, such as "what happened last month", set the period on each of them once. Search no longer reads dates out of the wording, so without it such a question finds fewer pages from its period. gbrain questions list shows the ids; then run gbrain questions pin --id <id> --since 30d, or --since 2026-03-01 --until 2026-03-31 for fixed dates. 30d is counted back from each refresh. Setting it refreshes the answer, which is a paid model call; --defer leaves that to the next cycle. Questions that aren't about a period need nothing.
