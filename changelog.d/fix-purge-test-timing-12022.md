**Two purge tests no longer fail on a slow machine.**

### Fixed
- A test helper that waits for Git commits gave a purge of many pages 30 seconds in total. It now allows 30 seconds without progress, so an effect that is stuck still fails.
- The test for a purge that would rewrite too many pages now waits up to 60 seconds for the refusal, instead of the 5-second default after which the answer is "still pending".
