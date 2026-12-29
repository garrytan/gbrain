---
kind: fix
---
On a brain with managed writes, add_link with dates of another period of the same relationship (left and rejoined, or a second day of an event) no longer replaces the stored dates. It adds a second row to the page's ## Links table, with link_source manual-2, and says so in its reply. To correct dates that ended up in a second row, remove the wrong row with remove_link and its link_source.
