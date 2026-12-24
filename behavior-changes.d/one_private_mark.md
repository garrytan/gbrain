---
kind: add
---
When your agent reads a page or fact marked private, the result now ends with a private_items notice that names it, on MCP and on the command line (the command line prints it on stderr, or under notices with --json). What a read returns and who may read it is unchanged. Agents also get one short text on when to mark something private: only what you wouldn't want anyone else to read. Add it to instructions an earlier version wrote with gbrain setup <harness> --instructions-only. To turn the notice off, run gbrain notices mute private_items.
