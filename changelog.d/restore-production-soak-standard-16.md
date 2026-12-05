**Restored the release scale validation workflow to 16-vCPU Ubicloud runners so the 600,000-page Postgres search latency check stays under its 3-second p95 limit.**

### Fixed
- Switched the `soak` job in `.github/workflows/production-soak.yml` back from `ubicloud-standard-8-ubuntu-2404` to `ubicloud-standard-16-ubuntu-2404` after 8-vCPU runs measured 3.2 to 4.2 second p95 search latency against the 3-second release gate while 16-vCPU runs pass at 1.5 to 1.6 seconds.
- Kept the daily release-validation schedule, `ubuntu-latest` planning job, `cancel-in-progress` concurrency setting, and 4-vCPU default in `ubi-runner.sh` unchanged, and updated the workflow tests and runner sizing docs.
