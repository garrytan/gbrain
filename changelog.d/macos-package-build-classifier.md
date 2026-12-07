**Check addon build inputs without spending a macOS cell on unrelated package edits.**

Rust-engine pull requests compare addon build hooks and the napi CLI dependency at the PR merge base. Master pushes keep the existing full macOS fallback. Bounded API, checkout, malformed path, and missing-base failures run the full job. This changes no engine behavior.
