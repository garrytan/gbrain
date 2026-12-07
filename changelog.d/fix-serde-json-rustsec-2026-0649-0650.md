---
important: security
---
**Update `serde_json` to `1.0.157` in Rust lockfiles to fix two JSON parsing security advisories.**

### Security
- Update `serde_json` from `1.0.154` to `1.0.157` in `rust/Cargo.lock`, `rust/bench/Cargo.lock`, and `rust/concurrency-bench/Cargo.lock` to resolve `RUSTSEC-2026-0649` (skipping JSON validation when deserializing `RawValue` from a map) and `RUSTSEC-2026-0650` (stack overflow when parsing untrusted nested JSON into `Value`), and sync `rust/concurrency-bench/Cargo.lock` with `gbrain-store` dependencies already locked in `rust/Cargo.lock` (GST-5566).
