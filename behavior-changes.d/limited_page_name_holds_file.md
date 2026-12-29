---
kind: fix
---
gbrain sync no longer opens a page that is private or limited to some people, and has no file, when a file with the same page name arrives that doesn't limit its readers. It holds that file (rename_held, page_name_taken), leaves the page as it is and syncs the rest. Rename the file, or give it the page's visibility or readable_by, then commit. A member who writes a deleted page anew under its name also keeps the readers that page named.
