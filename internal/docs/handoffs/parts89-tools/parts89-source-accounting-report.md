# Measured source accounting: Parts 9.1–9.4

## TL;DR

Against pinned master `05ec8436a9bde6ae72a18e6aea8e06f931b1a721`, final head `4dd0af4b641e6d70fbe682122a923d971d47fa2c` contains **+6,538 / −1,083 = 7,621 changed source lines canonically owned by 9.1–9.4**, including shared hubs. Charging every unmanifested post-8.7 residual (+9/−1) and the one mixed inherited/current deleted line to this group gives **+6,547 / −1,085 = 7,632 changed lines**, **7,368 below a nominal 15,000-line cap**. Added-lines-only use is 6,547, also below 15,000. These are manifest-owned scope counts, not the current PR's complete master diff and not a claim that accepted prerequisites have landed.

The complete eligible source diff is **+99,313 / −27,643 = 126,956 changed lines**. Its inherited dependencies still dominate the actual master comparison. Therefore the ownership-size result is measured and under the nominal cap, but the landing-base/source-cap gate stays provisional until the accepted prerequisite base resolves it.

## Reproducible output

Script: `/code/.plans/parts89-hub-attribution.mjs`

```
node /code/.plans/parts89-hub-attribution.mjs \
  05ec8436a9bde6ae72a18e6aea8e06f931b1a721 \
  4dd0af4b641e6d70fbe682122a923d971d47fa2c \
  /code/.plans/parts89-source-accounting
```

Machine-readable result: `/code/.plans/parts89-source-accounting.json`

Per-line ledger: `/code/.plans/parts89-source-accounting-lines.json`

Ambiguous/residual lines: `/code/.plans/parts89-source-accounting-unassigned.json`

Canonical ownership manifest SHA-256: `ad5d835cfe6ed87ca2442ce80d468fe2114f7b9e6b712bd7704c65867faf23c5`.

Pinned Part 8.7 prerequisite used solely as inheritance evidence: `756a5a73d5d912cf973e7f8f755996c7c63bc810`.

## Full disjoint accounting

Every eligible added/deleted physical line appears exactly once below. No relocation credits, netting, proportional estimates or duplicate counts.

| Ownership/evidence bucket | Added | Deleted | Changed |
|---|---:|---:|---:|
| Part 5 | 59,465 | 12,176 | 71,641 |
| Part 6 | 13,353 | 7,230 | 20,583 |
| Part 7 | 4,723 | 2,601 | 7,324 |
| Part 8 | 5,863 | 3,629 | 9,492 |
| Parts 9.1–9.4: exact canonical ownership | 6,538 | 1,083 | 7,621 |
| Unmanifested residual introduced after pinned 8.7 | 9 | 1 | 10 |
| Inherited through 8.7; exact Part 5/6/7/8 owner unresolved | 8,412 | 916 | 9,328 |
| Physical line contains canonical atoms from multiple parts | 802 | 2 | 804 |
| PR-8 (manifest label, not Part 8) | 58 | 5 | 63 |
| PR-B | 90 | 0 | 90 |
| **Total eligible source** | **99,313** | **27,643** | **126,956** |

Of the mixed bucket, +802/−1 contains only Part 5–8 owners; the other −1 line contains Part 5 and 9.4 atoms. Conservatively charge that entire deleted line to 9.1–9.4 for the cap, without changing the disjoint table.

The inherited-unresolved bucket is genuine ambiguity in the canonical manifest: +3,085/−148 is in unlisted files; +5,327/−768 is orphan imports, headers, shells and newer symbols in mixed-owner hubs. Its inherited status is not guessed: unchanged-line mappings to pinned 8.7 prove each surviving added line byte-for-byte at the same mapped source location; deleted base lines must already be absent in base→8.7 hunks. Exact ownership among 5/6/7/8 remains unknown, so those lines are not silently put in Part 5 or any other single part.

## Owned group including hubs

| 9.1–9.4 component | Added | Deleted | Changed |
|---|---:|---:|---:|
| Canonical whole files, 112 changed files | 6,443 | 1,018 | 7,461 |
| Exact canonical hub atoms, 5 changed hubs | 95 | 65 | 160 |
| **Exact canonical 9.1–9.4** | **6,538** | **1,083** | **7,621** |
| Conservative additional charge: post-8.7 residual | 9 | 1 | 10 |
| Conservative additional charge: mixed current/inherited line | 0 | 1 | 1 |
| **Cap comparison, nominal ~15K** | **6,547** | **1,085** | **7,632** |

Exact canonical split: 9.1 +3,878/−128 (4,006 changed); 9.2 +189/−56 (245); 9.3 +429/−253 (682); 9.4 +2,042/−646 (2,688).

Exact hub contribution: error-registry +1/−0; rust-engine +84/−63; confirming-reads +6/−1; routes +4/−0; write-map +0/−1.

The +9/−1 residual deliberately stays separate from canonical ownership. It includes two Rust reformat/reorder additions, three imports plus a two-line moved field/comment in rust-engine, a confirming-read note, one write-map array line, and the removed compact error-registry line. Several are formatting/movement of inherited content; no reduction is taken for that.

## Counting policy

- Count `git diff --no-ext-diff --no-renames --unified=0 master head`; additions use head AST, deletions use base AST. Physical changed lines include comments and blank lines in eligible source. Each source file reconciles to independent `git diff --numstat` before embedded-test subtraction.
- Eligible extensions: TS/TSX, JS/JSX/MJS/CJS, Rust and shell. Exclude docs/changelog/behavior-change directories, named test/spec/fixture files, test/tests/__tests__/fixture/fixtures/generated directories, and `*.generated.*`. Baseline TSV, workflow YAML and JSON manifests are not executable-source extensions. Production guard/measurement scripts do count; benchmark/smoke scripts remain executable source unless named as tests/fixtures.
- Also exclude inline Rust items carrying `#[cfg(test)]`, using a balanced-brace scanner that masks nested comments and string/raw-string literals. This removes +1,019/−6 embedded test lines that pathname-only filtering missed. No changed `#[test]` annotations remain in eligible source.
- Match complete canonical AST paths, including nested object members, spread entries, string-array items, reexports and normalized statement atoms. Never use last-name/suffix matching: the same member name can legitimately have different owners in separate containers.
- A member owns leading trivia/JSDoc from its AST full-start. Prefer the narrowest exact atom; shell fallback cannot beat a same-span exact member. A physical line containing multiple exact atoms of the same accounting part counts once in that part; different-part lines remain mixed rather than arbitrarily assigning to the first literal.
- Unmapped lines are not automatically inherited. Map residual lines through the pinned prerequisite comparison and verify the mapped line text; only established inherited scaffolding in a hub whose canonical atoms all belong to one part is allocated to that part (+3,256/−159). Otherwise preserve the explicit inherited-unresolved bucket.
- No application imports, database calls, configured gbrain CLI, network access, reviews, contacts, git writes or implementation edits. This task only modifies scratch accounting files.

## Hypotheses evaluated

1. **Parser gaps explain the partial count — accepted in part.** The old script omitted literal-array entries, spreads, shells/reexports and leading trivia. Exact full-path extraction fixes those measurable omissions. Its suffix matcher was unsafe because repeated names can carry different ownership.
2. **All unmapped lines are inherited — rejected as an assumption.** The canonical manifest is older than several changed symbols/files. Pinned prerequisite range mapping supplies actual evidence; +9/−1 residual lines are later and remain separately charged.
3. **All remaining unmapped lines can be uniquely split across Parts 5/6/7/8 — rejected.** Mixed-owner scaffolding and genuinely unlisted files lack a unique canonical owner. Report the 9,328 changed inherited-unresolved lines explicitly rather than invent ownership.
4. **A physical source line always has one owner — rejected.** Compact arrays have multiple member atoms. +802/−2 physical lines cross accounting groups; only one deleted line includes current-group atoms, and the conservative cap charges that line in full.
5. **Path exclusions remove every test — rejected.** Rust production files contain embedded `#[cfg(test)]` blocks. Excluding those changes the full-source total, but not the 9.1–9.4 cap result.
6. **Apply +5/−49 arithmetically to the master source count — rejected.** That is the c600→final edit delta, not the change in master→head numstat. Independently recounting both heads shows the complete master source count changes by −49 additions and −5 deletions, net −44 lines. Canonical whole-file 9-group ownership stays +6,443/−1,018 because removed receipt paths were absent from the canonical manifest; several registration atoms carry canonical inherited labels. The residual and inherited atom buckets change instead. Final doctor source matches master and no removed receipt member atom remains in the line ledger.

## Validation and limits

- Script syntax check passed.
- Per-file numstat conservation passed; disjoint table sums to +99,313/−27,643.
- Positive controls found canonical whole files, exact atoms, same-part compact lines, mixed-part compact lines, inherited unanimous scaffolding and embedded Rust tests before exclusions; zero remaining changed test annotations is therefore not an untested empty counter.
- 11,668 inherited added-line mappings (including allocated scaffolding) were compared byte-for-byte to pinned prerequisite source.
- Repository status was clean after measurement. No lifecycle file was edited by this task.
- Read-only accounting is exempt from /autoplan. No gstack workflow was claimed. Required install-check command is unavailable in current gstack checkout (`scripts/install.sh` missing); instruction issue recorded.
- This is one manifest-based source policy, not evidence that every dependency is approved or that the actual master PR meets a 15K cap. Accepted prerequisite landing remains the gating condition.

0 VMs left.

https://github.com/garrytan/gbrain/compare/05ec8436a9bde6ae72a18e6aea8e06f931b1a721...4dd0af4b641e6d70fbe682122a923d971d47fa2c
