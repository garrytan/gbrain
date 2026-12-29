**A plain-folder sync now names the notes it leaves out under a `skills/` folder.**

### Fixed
- On a managed brain, `gbrain sync` of a plain folder (not a Git checkout) leaves every file under a folder named `skills/`, at any depth, to the shared skill publisher. It did so without a word and counted those files as unchanged, so a note such as `career/skills/negotiation.md` never reached the brain while the sync reported success. The sync and its `--dry-run` now print the same notice as `gbrain import <dir>`: "N file(s) skipped: reserved skill path (publish skills with gbrain put-skill)", with the paths, and the files are counted in `reserved_skill_skipped` instead of as unchanged. Which paths are reserved does not change.
