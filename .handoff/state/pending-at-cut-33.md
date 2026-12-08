# EMBER-p16.4-witness-at-cut AP2 pending rows

Authority: `EMBER-p16.4-witness-at-cut`.

## Status

- Exactly 33 plan-only AP2 rows are `PENDING-AT-CUT <part>`; they are neither passes nor losses and do not change strict totals (`63/132` c, `72/172` d).
- No synthetic witness was made. The 20 historical blobs referenced by these pending rows were negative in all 21 discovered reachable local object stores; this checklist does not make a claim about remote audits.
- The separately recovered 5.1g ledger input `d7be17b923ce5a51c81d5b2b143675565af24065` is an exact 3,594-byte, SHA-1-verified witness and is not one of the 33 pending rows.
- At its named part cut, each pending row must record the actual part PR tree and prove: TypeScript typecheck; that part’s own parity test on PGLite, PostgreSQL, and Rust; and master-preservation. Do not claim that the unavailable historical three-way input was proven.
- PostgreSQL is absent and must remain `unverified`; no database is created or extended by this record.
- After the last part lands, these four paths must be byte-equal to trunk `af5f964b4bea5d2c09d42f42a82a33954c1b222a`, or a later verified trunk: `src/core/rust-engine/member-access.ts`, `src/core/rust-engine/members/facts.ts`, `src/core/rust-engine/members/ledgers.ts`, and `src/core/rust-engine/owner-ipc/typed-member-classes.ts`.

## Required proof checklist for every row

- [ ] At the named part cut, record the actual Part PR tree and run the required proof; do not prebuild a witness or claim historical three-way input proof.
- [ ] Do not use a synthetic nearby-base witness or a substitute/replacement-base policy.
- [ ] Part PR tree TypeScript typecheck passes.
- [ ] The part’s own parity case passes on PGLite.
- [ ] The part’s own parity case passes on PostgreSQL (otherwise mark PostgreSQL unverified, not passed).
- [ ] The part’s own parity case passes on Rust.
- [ ] Master-preservation passes for the part.

## Rows

| status | part cut | path | historical blob annotation (unavailable) | required evidence |
|---|---|---|---|---|
| `PENDING-AT-CUT 8.2` | `8.2` | `src/core/rust-engine/member-access.ts` | `0075916576da5aa73efd7dfd1aa51668aba633fd` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 8.3` | `8.3` | `src/core/rust-engine/member-access.ts` | `311604265efe0eae8a20919660f673ad1475a631` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 8.4` | `8.4` | `src/core/rust-engine/member-access.ts` | `34fe8f27540c892b7de66526ca09a2f9830fcd8a` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 8.4` | `8.4` | `src/core/rust-engine/members/facts.ts` | `3c83dde9aadfc01f30c88ca80363029f75a8a3ee` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 8.3` | `8.3` | `src/core/rust-engine/members/facts.ts` | `4bfac88af4137b3466484ce0eb56c64b821a4d16` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 8.4` | `8.4` | `src/core/rust-engine/owner-ipc/typed-member-classes.ts` | `63df0237505062d1a5d441c7a02190284094736c` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 7.5` | `7.5` | `src/core/rust-engine/members/ledgers.ts` | `82559db3b3bb14bd0a4a9cd0ad3203a1fd21f1a1` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.1h` | `5.1h` | `src/core/rust-engine/members/ledgers.ts` | `834882c390b8000db39f6d6d481154c7061eb808` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.10` | `5.10` | `src/core/rust-engine/members/ledgers.ts` | `9052712fb243406902a5f667caf96fc29243913c` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 6.1` | `6.1` | `src/core/rust-engine/members/ledgers.ts` | `9052712fb243406902a5f667caf96fc29243913c` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 6.2` | `6.2` | `src/core/rust-engine/members/ledgers.ts` | `9052712fb243406902a5f667caf96fc29243913c` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 6.3` | `6.3` | `src/core/rust-engine/members/ledgers.ts` | `9052712fb243406902a5f667caf96fc29243913c` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 6.4` | `6.4` | `src/core/rust-engine/members/ledgers.ts` | `9052712fb243406902a5f667caf96fc29243913c` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 6.5` | `6.5` | `src/core/rust-engine/members/ledgers.ts` | `9052712fb243406902a5f667caf96fc29243913c` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 6.6` | `6.6` | `src/core/rust-engine/members/ledgers.ts` | `9052712fb243406902a5f667caf96fc29243913c` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 8.3` | `8.3` | `src/core/rust-engine/owner-ipc/typed-member-classes.ts` | `95909ce44459d0bf52947db0a02c3965de3c2aba` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 6.7` | `6.7` | `src/core/rust-engine/members/ledgers.ts` | `a4ea3add78850baa0bcb35fb61624e7eff77fc33` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.1i` | `5.1i` | `src/core/rust-engine/members/ledgers.ts` | `ab2bcee6ef4cedef49c966670eb64daa040d67ad` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.4` | `5.4` | `src/core/rust-engine/members/ledgers.ts` | `b04bb43e1b4b91f2cccc6824bb1682d7b6c170ed` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.5` | `5.5` | `src/core/rust-engine/members/ledgers.ts` | `b04bb43e1b4b91f2cccc6824bb1682d7b6c170ed` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.6` | `5.6` | `src/core/rust-engine/members/ledgers.ts` | `b04bb43e1b4b91f2cccc6824bb1682d7b6c170ed` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.7` | `5.7` | `src/core/rust-engine/members/ledgers.ts` | `b04bb43e1b4b91f2cccc6824bb1682d7b6c170ed` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.8` | `5.8` | `src/core/rust-engine/members/ledgers.ts` | `baf147c5dbd6dd0f3f74e7457acd1669c949194f` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.9` | `5.9` | `src/core/rust-engine/members/ledgers.ts` | `baf147c5dbd6dd0f3f74e7457acd1669c949194f` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 8.2` | `8.2` | `src/core/rust-engine/owner-ipc/typed-member-classes.ts` | `e0bd229a87ced52760eee689b33252730ff8313b` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 8.1` | `8.1` | `src/core/rust-engine/members/ledgers.ts` | `e249bb9b7890657cf937948e961e450bdd4cc3d2` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 7.3` | `7.3` | `src/core/rust-engine/members/ledgers.ts` | `e3a9565d198fff031c78ccf5c590e368888b17b6` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 7.4` | `7.4` | `src/core/rust-engine/members/ledgers.ts` | `f4fb5a4dec7bac3d1f64f9e5c3be07f75030b640` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 6.8` | `6.8` | `src/core/rust-engine/members/ledgers.ts` | `fcf2e50cecd5343b1f58c7056c72e8abac81a698` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 7.1` | `7.1` | `src/core/rust-engine/members/ledgers.ts` | `fcf2e50cecd5343b1f58c7056c72e8abac81a698` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 7.2` | `7.2` | `src/core/rust-engine/members/ledgers.ts` | `fcf2e50cecd5343b1f58c7056c72e8abac81a698` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.2` | `5.2` | `src/core/rust-engine/members/ledgers.ts` | `fef71c94a376050d0f9fed3fef0f814015abc57d` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |
| `PENDING-AT-CUT 5.3` | `5.3` | `src/core/rust-engine/members/ledgers.ts` | `fef71c94a376050d0f9fed3fef0f814015abc57d` | typecheck; own parity PGLite/PostgreSQL/Rust; master-preservation |

## Source audit

- Matrix: `/var/tmp/p164/blob-audit-ember/full-21-blob-row-matrix.json`
- Matrix SHA-256: `6de33677ffcb1b30977b6162e5a1e68b4cdeb9585adf961d4be937a09370191c`
- The audit recovered the separate `d7be17…` object and negatively established the 20 historical objects annotated by the 33 rows above in the 21 reachable local stores audited.
