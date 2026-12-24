---
important: data-loss
---
**Text you typed into the brain's own copy of a note is no longer lost when you import a folder over it.**

<!-- behavior-change: folder_import_keeps_unread_file_13720 -->

### Fixed
- `gbrain import` no longer replaces a file in the brain's folder that holds text gbrain has not read yet. That text was on no page and in no history, so it was gone for good. Such a file is now refused by name, also with `--fresh` and when you import one file, and the rest of the folder imports. Reported by @DaCal90 (#13720).
- The message names the command that reads the file first: `gbrain import <the brain's file> --source <id>`. After that, import your folder again. `gbrain sync` does not read such an edit while it is uncommitted, or in a folder without Git.
- A `trust_tier` or `embed_skip` line you add to the brain's own copy of a note stays when you import the folder again. Before, the next import took it off the page, even when the folder had not changed.
- A page that keeps something an agent wrote also keeps its trust label when a folder import brings the rest from your file.
- An `embed_skip` or a lower `trust_tier` you set in the folder's file counts even when the page keeps text that was edited in the brain.
- A note with more than 200 timeline entries keeps new entries from both sides. If one was also taken out, gbrain can't tell which side did it, so that file is refused and you choose (`--fresh` takes the file's timeline).

**Still open:** a YAML comment (`# …`) typed into the frontmatter doesn't count as unread text, so the next import of a changed folder still removes it, as before. Put such a note in the body or in a key of its own, for example `note: call on Friday`.

Text an earlier import overwrote this way is not restored by this fix. Look for it in your own backups or in Git.
