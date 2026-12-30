---
kind: fix
---
A connection limited with gbrain auth create --min-trust, or any connection under trust.read_policy filter, no longer edits a page that get_page answers as page_not_found: edit_page answers page_not_found too, also when the connection wrote the page itself. Section append and prepend without expected_revision still work, and their answer says diff_withheld: true and shows nothing of the page. To change such a page, save it whole with put_page.
