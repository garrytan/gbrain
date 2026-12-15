**Move the three longest Rust engine Linux CI jobs onto 8-core Ubicloud runners with fail-closed fork fallback.**

### Changed
- Route trusted `garrytan/gbrain` runs of `shadow-follow`, `shadow-follow-pg`, and the Linux `addon` cell in `.github/workflows/rust-engine.yml` onto `ubicloud-standard-8-ubuntu-2404` while keeping external fork pull requests, fork repositories, and unknown events on free `ubuntu-latest`.
- Pin `linux-addon` to free `ubuntu-24.04` for glibc ABI parity with `ubicloud-standard-8-ubuntu-2404`, smoke-test and save its GitHub reuse cache co-located on `linux-addon`, and check each backend with `lookup-only` before saving in `addon` so Ubicloud backfills on miss and forks avoid duplicate saves.
- Keep `scope`, `checks`, `keyword-goldens`, `without-rust`, and `darwin-arm64` on their existing runners, and add fork-safety, ABI-pinning, and cache-backfill regression tests.
