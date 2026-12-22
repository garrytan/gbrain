---
kind: fix
---
A fact saved with remember under a renamed page's old slug is now filed on the renamed page and in its file. The next maintenance cycle also moves facts already saved under an old slug, or under a bare name that exactly one page now answers, onto that page. If another page has taken the old slug, a fact saved before it did is written to neither page: it stays active and recallable, and gbrain doctor and gbrain repair facts-rehome list it as old_slug_reused so you can say which page it is about.
