---
kind: fix
---
Facts in a page's facts table now get their embedding when the page is saved, so they can be found by meaning right away. On a brain that autopilot maintains, its brain-wide pass also embeds older facts that have none. Both use your configured embedding model, and the pass also follows the existing maintenance.embed_daily_usd setting; an older brain may embed a backlog over its first passes. To turn the pass off, run gbrain config set maintenance.embed_daily_usd 0 or set maintenance.auto to false. On Postgres brains with up to 25,000 chunks the pass also finishes the smaller keyword table. On a larger brain gbrain doctor names the command if that table was never built.
