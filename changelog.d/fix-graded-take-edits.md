---
important: data-loss
---
**A take that has been graded can no longer be changed, replaced or removed when its grade is stored only in the database (#12355).**

### Fixed
- `takes_update`, `takes_supersede` and `takes_remove` (and `gbrain takes update`, `supersede` and `remove`) used to check only the page for a grade. A grade saved straight to the database, as `grade_takes` does on an unmanaged brain, was missed, so the graded take's weight, source or date could be changed, it could be replaced, or it could be deleted with its grade. All three now check the database too, refuse with `invalid_params`, and leave the take, its grade and the page as they were.
- The check runs again just before the write commits, so a grade saved while the change was being prepared also stops it.
- An owner who confirms a request to remove a take with `gbrain trust confirm` can still remove it.
- `takes_resolve` on such a take now says it already has a grade, instead of failing with `storage_error`.
- Changing or adding another take on the page no longer copies an edited row over a graded take. Before, the old grade ended up on the new claim. If the page row for a graded take says something else and the write would also tidy the takes table, the write is refused and says how to put the graded text back. An agent connected over MCP isn't told that there's a grade, because it may not be allowed to see that take.
- A grade saved a moment after you resolved a take no longer replaces your answer. It's refused because the take already has a grade.
