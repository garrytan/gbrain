---
kind: default
---
search, query and recall now show, from each page that matches, the passages that match the question best, where a row used to hold the one chunk that ranked the page (or, on a long page, the section around it). A row's new more_matches field counts the other passages that match about as well; get_page reads the page whole. A recall over MCP that names no size holds 8 pages, more when they are short, and gives the call that returns the rest. A call that names return_unit, a budget, or a brain that has search.return_unit or search.long_page_unit set answers as before, and gbrain config set search.long_page_unit section restores the earlier default.
