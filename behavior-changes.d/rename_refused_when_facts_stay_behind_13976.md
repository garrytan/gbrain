---
kind: breaking
exception: data-loss
---
Renaming a page is now refused with facts_left_behind, and nothing changes, when the database login can't read and copy every record of what was purged from it, or can't read and change every fact of that source. Before, the rename went through and left them behind: purged text could come back under the new name, and facts could be deleted with the next page at the old one. This concerns only a database login limited by row-level security policies; an ordinary install notices nothing. Run the command as the owner of the database tables, or give the login the policies in docs/reference/engines-internals.md, with INSERT and UPDATE on fact_purges and take_purges for pages that had something purged.
