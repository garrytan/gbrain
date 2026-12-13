# addon-key: red only (stopped after red, fix is broad)

Branch `vorflux/part8-addon-key` = `661b367b792831c075ee6c0c7c22da2b111465c5` (pushed), off `719e8d859c`. Test `test/engine-parity/part8-addon-key.test.ts`, 72 cases.

| run | result | log |
|---|---|---|
| SQL only | 72 / 0 | `sql-first.log` |
| three arms, addon `p8-paths.node` (older build, made before the cargo-lock guard) | PGLite 72, Postgres 72, Rust 18 equal / 54 red | `red-paths.log` |
| with paths2 fix addon `p8-jp.node` | 33 / 39 | `../rawvalue/paths2-jp/addon-key-with-jp.log` |

Remaining Rust decoders that refuse a reserved key: insertWriteRequestGroup / insertWriteRequest intent and authority (`required` -> from_value: "invalid length 2, expected fewer elements in map"); cancelWriteRow outcome / errorDetail (WriteCancellation, WriteCompletion); insertRemirrorEffects WithdrawalEffectsSpec.data; admitJob data / quiet_hours / submission_authority; stampEffectClaim ownerJson (direct `serde_json::from_str`, effect_worker.rs:338); admitJob spend_authorization (jobs.rs:1146).

Scoped fix size: about 8 fields in 4 structs in 3 files plus the 2 text decoders. Broad census: 178 `Value` fields without `deserialize_with` across 72 store files (61 already use it). Decision for Ember.

Reach notes: stampWriteClaim / renewWriteClaim / completeWriteRow / readWriteRequestById are refused on the Rust engine and were tested through napi `openStore(...).brain`; stampLaneHeadClaim needs the managed_persistence capability patch; stored claim_owner has no Rust read member after reopen; topologyGeneration is scalar only; completeWriteRow not tested.
