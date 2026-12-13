# mf2red (MF-2): a reserved key in a redacted request's outcome

Branch `vorflux/part8-rawvalue-mf2red`, off `719e8d859c`. One test-only commit `32c33772cc`.

Cases in `test/engine-parity/page-purge-journal-direct.test.ts`: 'Part8 a reserved key in a redacted outcome and error detail reads back as written: top-level' and '...: nested'. Values `{"$serde_json::private::RawValue":"not JSON"}` and `{"nested":[{...same...}]}`, passed as outcome and errorDetail to redactWriteRequestRow, read with listWriteRequestsByRequestIds.

Red (p8-paths.node = 719e Rust, `parity-red-719e.log`): 2 pass / 2 fail. PGLite and Postgres serve both cases. Rust refuses both: `[rust] redactWriteRequestRow outcome is not JSON`, code `invalid_argument`.
tsc 0, check:regen-all 0, coverage --write 0 (insertWriteRequestGroup 23->24, redactWriteRequestRow 1->2, listWriteRequestsByRequestIds 4->5).

Gap (verbatim): jsonb_param (persistence.rs:398) decodes with serde_json and changes a reserved key on redactWriteRequestRow and stampLaneHeadClaim; master code, not changed by part 8; first item of the sweep.

Observed note: on redactWriteRequestRow the Rust arm refuses the reserved key (`invalid_argument`, "outcome is not JSON") instead of storing a changed value. stampLaneHeadClaim has no case here.
