# P17 backup handoff

TL;DR: This backup preserves the old integrated draft, not an accepted current-master cut.
We learned the integrated smoke fixtures pass in both orders. You should reuse them as source material and recalculate the new cuts.

## Scope and provenance
- p16.4 is void. No dependency on its arrival remains.
- The successor parts 8+9 work owns slices 8.5–8.7; this backup does not assign new-cut ownership.
- Base: `99504087d280a3d48beed470edc3f96a319d6989`.
- Old master input: `e5bdba554e633c1412118a60ae6ca473e8baa35b`.
- Existing merged input G: `b8820dcf10524cd0e27a5f38de3e4b07009617f4`.
- Frozen integrated plan SHA-256: `8c91600f22af17dd762473dde4d5b2472184b6f3edaee3e00930a211ee8dc701`.
- Frozen ledger SHA-256: `b3778fb9442c38a1108795c8da67e3e6bfa7c01114b90aae80cc3353bd9b02eb`.
- Smoke library SHA-256: `76040972ce76ad6eaa5e760ae7f62274ea7337e2454a34bb9b1d2533f6ae48df`.
- Another process moved the shared checkout to master during backup preparation. The original branch was preserved in a separate worktree.
- Recovery used the existing draft archive, exact frozen plan/ledger, Git override blobs, and final smoke library. No product fixes were added.

## Integrated smoke evidence
- All 40 cuts, 5.1d through 9.4: normal 40/40; actual reverse 40/40.
- Dynamic fill selected only the members required by each materialized cut.
- Actual reverse scratch-transforms `Object.keys(SMOKES)` to `Object.keys(SMOKES).reverse()` in test declarations.
- Earlier regex-alternation reverse claims were withdrawn; changing a filter does not reverse execution.
- Earlier isolated-plan results do not prove the integrated plan. The final frozen receipts do.
- Library: 34 files and 1,125 smoke markers. Original hidden-private-row assertions remain intact.
- Receipts: `parts-cutter/p17/receipts/p17-integrated-final-sweep/`.
- Metadata proposals cover 40 coverage outputs, 40 Postgres inventories, 40 smoke outputs, and the 5.4 package registration.
- These proposal blobs remain proposals; they were not all applied to the draft plan.

## Typecheck evidence
- Full-project cut 8.7: PASS, exit 0; peak process-tree RSS 10,013,380,608 bytes.
- Command: `python3 /var/tmp/p17-limit16.py /var/tmp/p17-full-typecheck16-memory.json timeout -k 30 900 node --max-old-space-size=14336 /code/garrytan/gbrain/node_modules/typescript/bin/tsc --noEmit --project tsconfig.json`.
- Node heap: 14 GiB; sampled watchdog: 16 GiB (17,179,869,184 bytes); no watchdog kill.
- Earlier full-project attempt under 9 GiB was killed at 9,664,086,016 bytes; it is not a pass.
- Generated-coverage project typechecks: 7/7 PASS at 5.1f, 5.3, 5.10, 6.8, 7.6, 8.7, 9.4.
- Those checks used each cut's tsconfig and ambient declarations; peak range 3,572,342,784–3,913,068,544 bytes.
- Direct-file compiler attempts without project settings were invalid harness evidence, not accepted checks.
- Receipts: `parts-cutter/p17/receipts/p17-final-endpoint-typechecks/`.

## A1 and raw accounting
- Final integrated A1 accounting: OPEN. No authoritative final total or 15,000-line cap verdict exists.
- Existing accounting is mapped-placement-only and excludes source-path overrides. It cannot certify the integrated plan.
- Hypothetical owner move delta: +167 mapped A1 to 8.1–8.7, −237 to 9.1–9.4, net −70 from unit accounting.
- Final raw additions: OPEN. Materialized merged-PR end-tree accounting and the 17,000 raw threshold check were not completed.
- Draft accounting tool/results remain in `parts-cutter/p17/receipts/a1-draft/`.

## Three fail-closed files: old owner cuts, not new-cut assignments
- `test/engine-parity/collate-slug-sources.test.ts`: owner cut 9.4 for all eight executable parity units; helpers start 5.1i.
  At 8.7 the file registers no tests and records 0 equal / 0 stopped. FAIL-CLOSED; not passing; no pin.
- `test/engine-parity/managed-import-sources-extract.test.ts`: owner cut 8.7.
  Four ordinary tests pass but record 0 equal / 0 stopped. FAIL-CLOSED as parity evidence; no pin.
- `test/engine-parity/slot-ends-unslotted-gap.test.ts`: owner cut 8.7.
  One test reports an expected divergence and 0 equal / 0 stopped. FAIL-CLOSED; not parity passing; no pin.
- Measurement ran 473 files with exit 0, but these three rows reject the candidate pin set. Normal pin enforcement remains OPEN.

## Owner-source placement
- `rust-owner-forwarded-writes.test.ts`: original 22 failing cases; exact G passes 29/0.
- `rust-engine-shell.test.ts`: original 2 failing cases; exact G passes 20/0.
- Minimum valid draft closure: 19 existing TypeScript units proposed from 9.3 to 8.7; NOT APPLIED to the integrated plan.
- Official candidate materialization passes forwarded writes 29/0, shell 20/0, socket-off guard 3/0, and source typecheck.
- Candidate last-cut tree comparison reports byte identity across 20,657 files; this is not a current-master re-cut proof.
- Proposal and proof: `parts-cutter/p17/receipts/p17-owner-moves.tsv` and `p17-owner-placement.md`.

## Other evidence and open checks
- Export memory: 40/40 old cuts passed; maximum 8,772,808,704 bytes at 6.7 under a sampled 9 GiB watchdog, not a kernel cap.
- SQL-text and adapter-digest checks passed all 40 old cuts; repaired watermark fixtures passed 16/16 affected cuts.
- Integrated ordinary-file rerun: 8.7 had 85/104 green files; 9.4 had 10/17 before the later package registration proof (18/0).
- Skipped addon cases, absent deferred files, dirty-tree doctor drift, and path-dependent doctor byte differences are not accepted passes.
- OPEN: current-master re-cut validity, final A1/raw, complete Rust pin enforcement, final exhaustive case verdicts, structural inventories, and publication/count/retention/callee-before-caller guards.
- OPEN: owner placement reconciliation and full final-cut identity after the successor applies proposals.
- No PR, merge, force-push, or product-source change forms part of this backup. This task stops after the backup push.
