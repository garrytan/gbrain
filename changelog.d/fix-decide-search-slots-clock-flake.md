**Freeze the decide test clock and scope the 100 ms timeout to the timeout case in the search-slots serial test.**

### Fixed
- Held the decide test clock across all three S3 fail-open cases and kept the tight 100 ms timeout scoped to the timeout case in `test/decide/search-slots.serial.test.ts` so slow CI runners no longer turn the provider 5xx or malformed-response cases into `skipped: 'late'` or `timeout`.
