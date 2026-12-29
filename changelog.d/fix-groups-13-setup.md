---
important: data-loss
---
<!-- behavior-change: opened_brain_missing_refused_12353 -->
<!-- behavior-change: auth_uses_selected_brain -->
**Setup and config commands no longer put an empty brain in the place of yours, replace a config they can't read, or make a key on the wrong brain.**

### Fixed
- **A brain on an unmounted drive.** When a PGLite brain that gbrain opened before is no longer at its path, every command and a plain `gbrain init` now stop and say so, for the main brain and for mounted ones. Before, they built an empty brain there, answered from it and saved into it. `gbrain init --pglite` still builds a new one when you ask for it. (#12353)
- **Running `gbrain init` again.** A plain `gbrain init` keeps a configured Postgres brain, and `gbrain init --pglite` keeps a configured local path unless you pass `--path`. (#12346)
- **`gbrain config set database_url` with a mounted brain selected** changed your main brain's address. It now refuses and changes nothing. (#12788)
- **A PGLite config without a path** now means the default brain in every command. Some commands opened a temporary empty one. (#12401)
- **A config file gbrain can't read.** Commands that save a setting now stop when `config.json` can't be read or isn't valid JSON, or when it is a link to a missing file. Before, they could write a new file in its place and lose the database address and keys. They also save only the setting they change, and update a linked file where it lives. (#12139)
- **A full disk.** When the disk or folder of a local brain takes no writes, gbrain now names that instead of calling the brain damaged. It starts no repair, and the brain opens again once there is space. (#12138)
- **`gbrain auth` uses the brain you select** with `--brain`, `GBRAIN_BRAIN_ID` or the folder. Before, it always used the main brain, so `gbrain --brain team auth revoke` left the team's key working. `gbrain connect --register` does the same. `gbrain mcp expose` and `gbrain bootstrap harness` work only on the main brain and now refuse another one named with `--brain` or `GBRAIN_BRAIN_ID`. If you revoked a key of a mounted brain with an older version, run the revoke again with `--brain <id>`.

Contributed by @DaCal90, who reported the config and disk gaps and proposed fixes in #12152, #12150, #12803, #12369, #12384 and #12428.
