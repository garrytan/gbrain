**Every pull request now builds the optional Rust engine and runs the tests that load it, so a change anywhere in the repository that breaks the Rust engine fails a check before merge.**

### Added
- A new check, `rust-addon-required` (`.github/workflows/rust-addon-required.yml`), runs on every pull request and every push to master with no path filter. It reuses the addon built for the same `rust/` tree or builds it, fails when the addon is missing, and runs the 15 addon test files no other workflow ran plus the Rust arm of every engine parity file and of four more parity files. It takes about 6 to 8 minutes per head on a cache hit.
