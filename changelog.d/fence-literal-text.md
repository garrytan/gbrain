---
bump: patch
important: data-loss
---

**A fact with `<br>` or `~~` in its text stays one fact, and stays forgotten after you forget it.**
<!-- behavior-change: fence_literal_text_13047 -->

### Fixed
- A fact whose text contains `<br>`, such as "Mon-Fri 9-17<br>Sat 10-14", no longer turns into a second fact with a line break the next time its page is edited. Forgetting or purging it now holds. Before, the copy stayed and gbrain listed it as active. (#13047)
- A fact that starts and ends with `~~` is no longer taken for a struck-out one. Before, it disappeared when the brain was rebuilt from its files. (#13047)
- Both also work for takes, and for facts saved before this version. If an older version already made a copy with a line break, the original is retired the next time gbrain reads the page. The text stays as the copy, and forgetting that ends it.
- The nightly run and `gbrain repair facts-home` now write such facts into their page. They used to skip them with `fence_unrenderable`.

### Changed
- In the page's file, a fact's own `<br>` is stored as `&#60;br>`, and `~~` at its start as `&#126;~`. Both look the same when the page is displayed. A line break is still stored as `<br>`.

### Known limit
- If several gbrain servers share one database, upgrade all of them. An older one reads `&#60;br>` as those characters and makes a copy of the fact, as it already did with `<br>`.

Contributed by @ArashNasrEsfahani
