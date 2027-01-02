---
kind: fix
---
`gbrain auth` and `gbrain connect --register` now act on the brain you select with `--brain`, `GBRAIN_BRAIN_ID` or the folder, not always on the main brain. If you revoked a key of a mounted brain with an older version, that key may still work: check with `gbrain --brain <id> auth list` and revoke it again. `gbrain mcp expose` and `gbrain bootstrap harness` refuse a brain other than the main one.
