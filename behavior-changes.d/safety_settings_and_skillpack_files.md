---
kind: fix
---
import.require_configured_root and search.mcp_keyword_only are now on with yes, on, 1 and TRUE, not only with true. If you had one of them set that way, it takes effect with this version; turn it off with gbrain config set <name> false. gbrain skillpack pack leaves hidden files (names that start with a dot, except .gitignore) out of the tarball and names them; rename a file that belongs in the pack. A skillpack from Git with a link that points outside the pack is no longer installed; its author has to put the file itself into the pack.
