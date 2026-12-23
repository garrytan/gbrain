**All macOS tests run every night on `master` instead of before every merge.**

### For contributors
- Merge trains, pull requests and pushes to `master` no longer start or wait for a macOS job: `macos-validation`, the macOS cells of Test, and the Rust engine's macOS addon cell. A bug that only shows on macOS can now show up a day late. A red nightly opens an issue.
- The `macos-validation` label still runs them before a merge, for changes to macOS-only code.
- A release is published only after both `macos-validation` jobs passed on its code. When no Mac was free in time, the release run says so.
- The Rust engine's macOS addon cell now also runs in the nightly schedule, and the darwin `native-locks` cells count there.
- Linux and Windows checks are unchanged.
