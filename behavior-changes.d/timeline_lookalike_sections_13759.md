---
kind: fix
---
Saving a whole page without its Timeline section is now refused (timeline_rows_would_be_removed) also when the new text holds an ordinary History or Timeline section without dated entries, a heading inside a code example, a dated section from the page's own text, or a new History section beside the Timeline. Until now such a section counted as the Timeline, and the page's dated entries were deleted. To delete them on purpose, send an empty Timeline section or drop_timeline: true. Entries lost earlier are in the page version saved just before the rewrite.
