---
important: data-loss
---
**Connecting gbrain to an agent no longer damages a CLAUDE.md or AGENTS.md that is not saved as UTF-8.**

### Fixed

- `gbrain setup`, `gbrain bootstrap harness`, `gbrain connect --install` and `gbrain compile-context` keep every byte of an instruction file saved as Windows-1252 or UTF-16, on install and on removal. Before, each letter gbrain could not read was replaced by U+FFFD in the whole file, for good, and the command reported success. Now the command names the file, asks you to save it as UTF-8 and run it again, and exits with an error. `gbrain setup`, `gbrain connect --install` and `gbrain bootstrap harness` do so before they register, revoke or write anything. Files in UTF-8 are handled as before. (#13615)
- `gbrain bootstrap contract --repair` refuses such an `AGENTS.md` before it takes its backup. Before, the backup had the same letters missing as the file. (#13615)
- An older gbrain on the same computer still damages such a file, so update every copy. (#13615)
- Letters an earlier version already replaced cannot be restored by gbrain. Look for them in your own backup or in the file's Git history. (#13615)

Contributed by @DaCal90.
