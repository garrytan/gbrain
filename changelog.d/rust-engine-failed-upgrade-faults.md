**New tests check that a Rust-engine brain whose store upgrade fails partway still opens whole on the next try.**

### Tests
- New Rust store tests break the store-format upgrade that adds the keyed lookups in two more places. One is a write that fails partway through rebuilding the keyed index. The other is a commit whose sync to disk fails inside the record engine. In both cases the open reports the failure, and the next open finds either the old brain, byte for byte, or the whole upgrade, never a mix. The brain then answers as an upgrade with no failure would. No behavior changes; nothing to do on upgrade.
