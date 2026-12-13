# RawValue regression check and test-first branch

Untouched baseline cb87613c3f, scratch worktree, addon p8-audit8.node: the boundary case FAILS on Rust, while SQL arms agree. At the accounted limit all return 22P05; one byte over SQL returns 22003 while Rust returns 22P05. The bug predates 61c3dabfd3. Scratch test removed.

New branch vorflux/part8-rawvalue starts at 61c3dabfd3. Test-only red commit 08255464b21d20193030eb4e81edb1dac3dee9f9 is pushed. Full segmented-body file: 67 pass / 2 fail. SQL arms pass; Rust fails the boundary/error-precedence case and object round-trip case. No fix is committed yet.

The raw_value Cargo feature is required by jsonb_exact.rs to preserve stored PostgreSQL numeric digits. serde_json::Value's generic Deserialize recognizes the reserved key in any map format; serializing and reparsing at the NAPI boundary does not avoid that interpretation. The central jsonb custom-field helpers cover some fields, not all generic Value arguments/fields. A global remedy requires a JSON-value representation or dependency-level change rather than a page-body-only patch.
