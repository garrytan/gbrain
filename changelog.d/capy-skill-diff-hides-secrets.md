**Skill diffs hide secrets, and evolve, activate and undo keep execute bits and folder permissions.**

### Fixed
- `gbrain skills diff` redacts secrets in the draft's contents, its file names and its own path, in both the text and `--json` output, and names a file too large to compare line by line instead of stalling on it.
- A skill version now includes its files' execute bits, so making a script executable (or not) is a change that `diff` shows and `undo` can put back. `undo --to` still accepts a version id saved by an earlier release.
- Undo history is kept per skills folder, so a skill saved into two folders keeps its newest versions in each.
- `activate`, `evolve` and `undo` take the skill's lock before reading the live copy and write the history and save log under it. A second command on the same skill meanwhile stops with the new retryable `skill_busy` code.
- A new version can turn a file into a folder, or a folder into a file. A failed swap puts every live file, folder and permission back, and names any step it could not undo. Folders a new version empties keep their permissions.
- A draft that has been activated can be edited and activated again. Its base record is read only from a small regular file, never through a link.
