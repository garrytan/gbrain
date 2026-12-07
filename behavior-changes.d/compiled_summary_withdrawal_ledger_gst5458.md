---
kind: fix
---
gbrain compile-context now tracks every written summary file (core and non-core) in the owner-local 0600 ledger at ~/.gbrain/compiled-core.json with a withdrawal and purge digest, local gbrain forget and gbrain forget --purge warn when tracked summary files may still hold a withdrawn or purged world fact, the OpenClaw core profile memo checks world withdrawals on every turn instead of waiting up to 60 seconds, and gbrain doctor adds P0 check compiled_context_withdrawal_stale (confirmed on-disk leaks) plus hygiene check compiled_context_withdrawal_hygiene. Pre-upgrade tracked files report a hygiene warning until you re-run gbrain compile-context.
