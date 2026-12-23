---
important: data-loss
---
**Importing a notes folder again no longer deletes what was added or edited on its pages in the brain.**

<!-- behavior-change: folder_reimport_keeps_edits_13720 -->

### Fixed
- `gbrain import <folder>` run a second time keeps what agents and commands wrote on the pages since the last import. Before, every page that differed from its file was replaced, even when the file had not changed, so timeline entries, facts, takes, links and text edits were removed and the run said "imported". Reported by @DaCal90 (#13720).
- When only the file changed, its new text is imported and the timeline entries, facts, takes and links added in the brain stay. Frontmatter is compared key by key, so a key taken out of the file goes from the page and a key added in the brain stays.
- When the file and the page changed in the same part, that file is refused by name (`file_drift`), the page stays as it is and the rest of the folder imports. The message says how to keep the page or, with `--fresh`, the file. A first import does the same with a page whose text was written in the brain.
- A page deleted in the brain is no longer brought back by its file, also with `--fresh`. If the file changed, it is refused by name until you restore the page (`gbrain restore <slug> --force`) or take the file out of the folder.
- When a second folder has a file with the same path as a page the brain added to, the message says to rename one of them or to import that folder into its own source (`--source`).
- Folders imported by an earlier version are covered too. If that version's records no longer say which file a page came from, a changed file is refused once and you choose. Importing one file by name still replaces its page.

Text typed into the brain's own copy of a note is kept once gbrain has read that file (`gbrain import <that file>`). Until then a folder import still overwrites it, and it cannot be brought back; a fix follows. Documents imported with `--convert-documents` have their own fix (#13341).

Two more cases still lose text, as before this release:
- **Managed writes turned off:** a second folder import still replaces every page that differs from its file, so what was added in the brain goes.
- **A second folder with a file at the same path:** when nobody changed the page in the brain, that file still replaces it. The first folder's file still has its text.

Pages an earlier import overwrote are not restored by this fix. Run `gbrain history <slug>` to look for the lost version, and `gbrain revert <slug> <version> --force` to bring it back.
