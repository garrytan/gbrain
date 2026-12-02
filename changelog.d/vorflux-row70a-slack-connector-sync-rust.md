**A managed brain on the Rust engine now syncs Slack connector sources.**

### Fixed
- On a Rust brain in managed mode, `gbrain sync` of a Slack connector source now imports channel days, updates edited days, removes emptied days, marks a channel's older days private when the channel turns private, and holds and later rebuilds a day whose thread reads keep failing, the same way it does on PGLite, on one host and on a multi-user store. Before, it refused with `engine_capability_missing`. Connector kinds the Rust engine does not serve yet still refuse before they fetch anything, and `gbrain engine swap --to rust --plan` names only those kinds as the known loss.
