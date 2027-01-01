**The full end-to-end test run spends less time waiting for its throwaway databases.**

### Changed
- For contributors: the Postgres servers in `e2e.yml` run without crash protection (`fsync`, `synchronous_commit` and `full_page_writes` off), as the Ubicloud test machines already did. Tests that measure write speed, and the persistence validation suites, keep the real settings.
