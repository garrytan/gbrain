**Linking someone's page to a portfolio page no longer marks every company on it as one they invested in.**

### Fixed
- A person's page that linked to a page with "portfolio" in its address or title typed every company link on the page `invested_in`, so "who invested in X" named people who never did. A linked page's address or title now counts as a name, not as a statement, and the word "portfolio" alone says nothing about the subject. "Her portfolio includes [[Acme]]" and pages that call someone a partner or an investor keep the type. Fixes #14749. Contributed by @thebergerking91.
- "[[A person]] is a co-founder" on a page no longer types the link to that person as `founded`.
- Wrong links that are already stored go away on their own: after the upgrade every page reads its links again once, without model calls, in the regular cycle or with `gbrain extract --stale`. `gbrain extract --stale --catch-up` does it in one run.

<!-- behavior-change: portfolio_link_names_14749 -->
