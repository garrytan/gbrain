# Parts 8/9 landing order

Status: HELD. No PR, review, CI, /ship or landing clearance exists.

Authority: EMBER-parts89-94-receipt-path-b, December 9, 2026 PST.

1. Preserve the existing prerequisite and numeric cut order. Do not integrate held part 5 heads.
2. Ember main routes the receipt storage sub-slice to the 5b lane. This session does not implement native receipt storage or touch 5.1a/5.1e lifecycle files.
3. Land the 5b-07 receipt sub-slice before 9.4, or in the same landing slot as 9.4. Never land 9.4 first.
4. Keep 9.4 HELD at its pushed head until doctor output matches PGLite bytes, or a typed refusal matches the reference bytes.
5. Keep the seven held repair/doctor positives open. Receipt removal does not prove them. Keep the duplicate `insertPinnedQuestion` property (TS1117) open on held 9.4 beside the receipt byte difference.
6. Keep 9.3 gate A1 open for `refusal-swallows-lane4.test.ts:85`. Do not port `73c7d90128` independently. After parts 5, 6 and 7 land, merge master by plain `--no-ff`, then rerun the 7.2 caller proof. No pin relaxation.
6. Keep the approximately 15K own-source cap open until measured shared-hub attribution and the accepted prerequisite base resolve it.

Rust must never print healthy for receipts it cannot read. The reference raw read refuses on Rust and produces health unknown. PGLite reports healthy, empty receipts. This byte difference is still open.
