---
important: data-loss
---
**`gbrain skillpack harvest` no longer deletes files gbrain already had.**

### Fixed
- Harvest now checks the host files in a private temp folder and copies them only after the privacy lint passes, so a hit leaves gbrain unchanged. Before, `--overwrite-local` over a skill gbrain already had could delete the whole existing skill folder, and a new skill's hit could delete an existing file named in its `sources:`. Contributed by @DaCal90 (#12694).
- The privacy lint skips files `scaffold` already hands out, so gbrain's own unchanged copy of a bundled skill can no longer fail a harvest. An existing file `scaffold` does not hand out yet is still scanned.
- `filesCopied` and the `files:` line list only written files. The command prints `files: 0 copied` when it wrote nothing.
- A malformed private-patterns file or a target that is a dangling link now stops the harvest before anything is copied. If a write fails part-way, the files copied so far have passed the lint, and a rerun with `--overwrite-local` copies the rest.
- A file someone saves in gbrain while harvest is scanning is kept. Harvest then stops without adding the skill, and a rerun with `--overwrite-local` scans that file.
