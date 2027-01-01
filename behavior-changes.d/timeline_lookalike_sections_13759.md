---
kind: fix
---
Saving a whole page without its Timeline section is now refused (timeline_rows_would_be_removed) also when the new text holds an ordinary History or Timeline section without dated entries, a heading inside a code example, or a dated section the page already kept beside its Timeline. Until now such a section counted as the Timeline, and the page's dated entries were deleted. To delete them on purpose, send an empty Timeline section or drop_timeline: true. Entries lost earlier are in the page version saved just before the rewrite.
