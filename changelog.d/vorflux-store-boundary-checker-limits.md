**The Rust store dependency check now catches more indirect imports and stops rejecting some valid code.**

### Fixed
- Check imports that reach another storage domain through chained aliases in macro tokens, a `*` re-export of an outside-crate type, a test-only `*` re-export, a renamed or wrapped macro, a file module inside a block-local inline module, a `::` macro repetition separator, or a crate-root macro body.
- Stop rejecting `use ::serde_json::Value;` in serde attributes, root test modules loaded with `#[path]`, prose in `#[must_use]` and `#[deprecated]`, and serde `with` helpers imported from another crate.
- `--edges` and `--allowlist` now exit 1 when the source tree has errors, so a regenerated allowlist cannot be silently incomplete. The dependency count and allowlist do not change.
