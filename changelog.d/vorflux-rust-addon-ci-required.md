**Every pull request now builds the optional Rust engine and runs the tests that load it, so a change anywhere in the repository that breaks the Rust engine fails a check before merge.**

### Added
- A new check, `rust-addon-required` (`.github/workflows/rust-addon-required.yml`), runs on every pull request and every push to master with no path filter. It reuses the addon built for the same `rust/` tree or builds it, fails when the addon is missing, and runs the 15 addon test files no other workflow ran plus the Rust arm of every engine parity file and of four more parity files. A file passes only on its own finished run whose report counts match its test results, and only with proof that its addon tests or its Rust arm ran. It takes about 4 to 5 minutes per head on a cache hit.
