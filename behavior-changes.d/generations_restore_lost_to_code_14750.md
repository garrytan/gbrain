---
kind: default
---
`gbrain repair generations --since` (the command doctor prints) now finds every fact a page lost because its facts table ended up inside a code block, also when the page's table has changed since. Before, such a page was missing from the list. By default only those facts come back. Rows that a save left out of a table it kept are listed as `ambiguous`, because somebody may have removed them on purpose, and come back only with `--include-ambiguous`; before, the restore brought them back with the rest. Look at the list again if an earlier preview was empty.
