**Isolate snapshot-restored PGLite brain IDs and fix three intermittent test flakes.**

### Fixed
- Re-randomized `persistence_brain.brain_id` when restoring an in-memory PGLite snapshot so separate test brains no longer collide on shared local-writer files.
- Replaced the in-place manifest overwrite in the Rust addon identity test with an atomic rename so fast Linux filesystems always record a distinct file inode.
- Used a deterministic high-entropy token ID in the guest-note output redaction test so random low-entropy UUIDs no longer skip the high-entropy redaction rule.
- Subtracted PGLite's double-counted WebAssembly linear memory from the file-drift repair heap test so WASM memory growth is not misread as a JavaScript memory leak.
