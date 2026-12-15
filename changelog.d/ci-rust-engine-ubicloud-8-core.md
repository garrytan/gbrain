**Move the three longest Rust engine Linux CI jobs onto 8-core Ubicloud runners with fail-closed fork fallback.**

### Changed
- Route trusted `garrytan/gbrain` runs of `shadow-follow`, `shadow-follow-pg`, and the Linux `addon` cell in `.github/workflows/rust-engine.yml` onto `ubicloud-standard-8-ubuntu-2404` while keeping external fork pull requests, fork repositories, and unknown events on free `ubuntu-latest`.
- Smoke-test and save the Linux addon reuse cache inside `linux-addon` on `ubuntu-latest` so later runs keep hitting GitHub Actions cache even when the Linux `addon` job runs on Ubicloud's separate cache backend.
- Keep `scope`, `checks`, `linux-addon`, `keyword-goldens`, `without-rust`, and `darwin-arm64` on their existing runners, and add fork-safety and runner-routing regression tests.
