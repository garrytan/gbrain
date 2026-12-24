---
kind: fix
---
gbrain import no longer replaces a Markdown file in the brain's own folder that holds text gbrain has not read yet (an edit made by hand). That file is refused (source_changed), also with --fresh and for a single file, the run exits 1, and the rest of the folder is imported. To go on, read the brain's file first with gbrain import <that file> --source <id> (the message gives the exact command), then run the import again. Text an earlier import overwrote this way is in no page history and is not restored.
