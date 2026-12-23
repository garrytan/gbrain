---
kind: fix
---
Automatic fact extraction no longer saves a fact about the page it was read from, because it only repeated that page. Facts about other people, companies and projects are saved as before, and so are facts stated with remember, with extract_facts or in a page's Facts table. Facts already saved are kept.
