---
kind: fix
---
gbrain init now finishes a first gbrain init that was stopped or refused, as long as nothing was saved in the brain since. Before, it said "Brain ready" and left managed writes off, so on Postgres agents could not save pages. A brain with a page, a fact, another source, another person's login or a --db-only choice is left as it is; there gbrain init says when managed writes are off and which command turns them on.
