---
bump: patch
---

### Fixed

- `gbrain claims check` and the `check_claims` tool now read the sign of a number. Before, a draft saying "margin was 8%" or "net income was $2,100,000" read as **supported** by an approved line saying -8% or -$2,100,000, so a loss could be stated as a profit with a citation. Those drafts now read as conflicts. A minus right before a number or its currency symbol (`-8%`, `−8%`, `-$2.1M`, `$-2.1M`) is its sign, while ranges such as `10-12`, words such as `B-8` and list bullets stay as they were. Contributed by @Barack-zero-to-one.

<!-- behavior-change: claims_check_number_sign -->
