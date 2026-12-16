**Search and query warn when they cannot check for held files.**

### Fixed
- If a held-file summary read fails, search and query keep the results but mark them as degraded and omit the unverified count. A successful check with no held files still reports zero in source freshness. Contributed by @Masashi-Ono0611 in [gbrain#11652](https://github.com/garrytan/gbrain/pull/11652).

<!-- behavior-change: search_held_summary -->
