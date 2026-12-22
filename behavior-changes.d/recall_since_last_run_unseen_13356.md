---
kind: fix
---
gbrain recall --since-last-run now remembers only what it printed. Before, recall --since-last-run --supersessions (the briefing skill's first command), and a run narrowed to an entity, --grep or a session, marked every new fact as shown, so the next plain run could say nothing was new. Those runs now keep a position of their own. No fact was deleted: gbrain recall --since with a date before the briefings that came up empty still lists the facts that happened after it. On a thin client the window is now measured on when a fact was saved, so a fact filed today about last week is shown; this needs the brain host on this version too.
