**Pull-request CI runs faster by using treeless partial clones for Stress plan and coverage-report checkouts and splitting enumeration and census tests across six shards.**

### Changed
- `Stress plan` in `.github/workflows/stress.yml` and `coverage-report` in `.github/workflows/test.yml` now pass `filter: tree:0` alongside `fetch-depth: 0` so git fetches the full commit graph and working tree without pulling historical blobs across thousands of remote branches.
- `enumeration-census-tests` in `.github/workflows/test.yml` now shards its exact test corpus across six timing-balanced runners instead of two, keeping every census test and required check unchanged while shortening PR turnaround.
