**Searches that weigh a page's date are faster on large Postgres brains with several sources.**

### Fixed

- **A search with dates, or one that prefers recent or important pages, no longer spends up to two seconds looking up the dates of the pages it found.** Postgres could take a slow index for that, page by page. Each page is now looked up directly, about 100 of them in 20 milliseconds. On a test brain of 800,000 pages such a search went from 2.2 seconds to 0.25. The answers and their order stay the same.
- **Hiding duplicate pages from a search reads each found page's text once instead of up to four times.**

Contributed by @snilssonb12
