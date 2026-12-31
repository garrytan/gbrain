**Searches that weigh a page's date are faster on brains with many sources.**

### Fixed

- **A search with a date, or one that prefers recent or important pages, no longer waits up to two seconds for the pages' dates.** On Postgres, reading the dates and importance of about 100 found pages could take 0.5 to 2 seconds each, because every page was looked up through a slow index. Each page is now looked up directly, in about 20 milliseconds for all of them. The answers and their order stay the same.
- **Hiding duplicate pages from a search reads each long page once instead of up to four times.**

Contributed by @snilssonb12
