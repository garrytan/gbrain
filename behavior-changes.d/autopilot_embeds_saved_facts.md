---
kind: fix
---
On a brain that autopilot maintains, its brain-wide pass now embeds saved facts that have no current embedding, so they can be found by meaning. This uses your configured embedding model and the existing maintenance.embed_daily_usd setting; an older brain may embed a backlog over its first passes. To turn it off, run gbrain config set maintenance.embed_daily_usd 0. On Postgres brains with up to 25,000 chunks the pass also finishes the smaller keyword table. On a larger brain gbrain doctor names the command if that table was never built.
