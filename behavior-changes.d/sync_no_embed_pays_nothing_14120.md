---
kind: action
---
gbrain sync --all --no-embed no longer queues paid embedding jobs on a Postgres brain. If a scheduled job relies on it to embed new pages, remove --no-embed: the sync then still leaves embedding to capped background jobs. To embed by hand, run gbrain embed --stale --source <id>. A first sync and gbrain sync --full now embed only the source they sync; run gbrain embed --stale for what other sources still wait for.
