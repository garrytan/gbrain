---
kind: fix
---
A connection limited with gbrain auth create --min-trust, or any connection under trust.read_policy filter, no longer changes text with edit_page on a page get_page answers as page_not_found: edits and section replace answer page_not_found too. Section append and prepend still work, and their answer says diff_withheld: true and shows nothing of the page. A page that still reads as the connection itself saved it is edited as before.
