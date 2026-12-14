**Simplify the Rust fact-purge planning bindings with one typed local macro.**

### Changed
- Replace eighteen identical hand-written N-API wrappers in `rust/crates/gbrain-napi/src/families/purge_plan.rs` with one local `brain_required_args_methods!` macro in `rust/crates/gbrain-napi/src/store_binding.rs`, removing 150 net lines while preserving every exported symbol, argument label, and runtime behavior.
