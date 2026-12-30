---
kind: add
---
get_page reads many pages in one call: give slug a list of names, or a common beginning ending in * such as chats/2026-*, with the same grep or section you would use on one page. The answer has the matching text of every page, says which pages it covers and which had no match, and names the call for the rest. On the command line: gbrain get 'chats/2026-*' --grep "decided". A slug ending in * that names no page used to answer page_not_found; it now reads the pages that begin that way. Reading one page is unchanged.
