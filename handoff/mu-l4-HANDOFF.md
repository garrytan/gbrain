# Handoff: per-user access lane and extract_entities member stubs

Written 2026-12-06 about 12:00 PM PST (Sun Dec 6). This file is the one complete
handoff for the successor session. It names people only by role: "the
coordinator" (who sends rulings) and "the owner" (who approves plans).
Ruling references below use the coordinator's message time, not its thread code.

## 0g. Second intake (neon/carbon rulings), 2026-12-07

This section supersedes 0f's remaining-work list. The lane owner's rulings TAG:EMBER-mu-l4-neon:0905-PST-1207 and
TAG:EMBER-mu-l4-carbon:0915-PST-1207 ordered a second intake. Everything the rulings assigned to this lane is done,
committed and pushed. Pushed lane head: `0cfe54a2f7a4fdf6366578d0d27239077c23d1d1d` (fast-forward).

### The merge

`542986f6ad` merges the multi-user trunk (`56c112bb61`, the privacy push) into the lane, as ordered. The Rust addon
was rebuilt from the merged tree (`/var/tmp/mu-l4/addon.node`). The trunk has since advanced to `397ed0a8b0`;
the lane has not merged that yet. `bun install` refreshed the lockfile; coverage.tsv, the CLI reference, llms and
the shadow adapter digests were regenerated.

### Finding-to-commit map

- MF1 hidden vs missing source timeline: `42af69ac49` (a missing source's bullet carries no link markup, matching a hidden source's).
- MF2 live write authority: `eab8295656`. What the trunk already closed: disable and owner demotion (0d354f91c2's in-authorizeWrite binding read, pinned green at base). Fixed here: labelled-only and rebind (timeline 0, links 0 after).
- MF3 disabled between checks: `863f341aed` (test-only; the trunk closes it — `readable_by_invalid` on default where the readers stamp checks first, `permission_denied` on work).
- MF4 readPageSnapshot receiver bug: TRUNK-OWNED, not fixed by the lane, per the ruling.
- MF5 Rust write-transaction read-back: `aa58f271db` (keyed on the transaction's own write — the mark — never _txScope; read-only clones keep the caller's policy; chunks kept, no write-verify-guard row, chunk recall asserted).
- MF6 coordinator lock upgrade: `cca0c6a240` (source rows locked once, in id order, at the strongest mode; no SHARE-then-UPDATE upgrade; 40P01 repro at base, gone after).
- MF7 stub-write lock order: `0c50b75aea` (source rows FOR SHARE in id order before page keys, through a new first-statement beforeWrite hook; the Postgres 40P01 at base is gone).
- MF8 + C-L4-2 owner-only writer policy: `6b411a7f7c` (the write-path read policy applies the owner-only test for every caller that is not the live owner speaking for itself; demoted owner, slug-fenced owner credential, on_behalf_of owner audience and subagent namespace each answered as a missing page, per case, on every arm).
- MF9 + C-L4-3 test integrity: `f1a01efca0` (the duplicate F3 test replaced by a real serialized owner-change race on every arm; all six arm-filtered loops assert their arm count; a mutant run is the evidence).
- MF10: F6 typed storage failures fail the call `d05388a9fb`; F9 retirement target vanished mid-call `897b5c3ccc`; the managed backlinkCreated holding-page check `e0f767140f`.
- C-L4-1 hidden-page oracle: `ac595587a1` (a fenced caller's hidden and missing entity pages answer identically; an unfenced caller's skip is unchanged).
- B2 merge fallout: `4afe0c607c` (test-only pin; 0d354f91c2's binding read means the owner change lands the page stamped under the writer's member identity — never shared — so the old refusal expectation was stale; derivation in the commit message).
- Should-fix: checksWriter fails closed `bf3ad4d92d`; onWrittenStub per-attempt state `fd962f845b`; recordTimelineFlag keyed read (no 1,000-row window) `32d11feb99`; the opposite-order OCC race genuinely races and asserts the stored readers `837ce0b99b`; config unset owner under source locks `9241e23a55`; shadow adapter digests `ca434701f9` and again `0cfe54a2f7` (the store-member edits came after); changelog and regen `0cfe54a2f7`.
- Notes: `0824b13075` (search_exact matches field; the labelled-only finally reset; the parked put's outcome asserted; the disabled-member refusal code is the trunk's permission_denied). engines-2-more.md was verified current, unchanged.
- The engines-2-more reviewer NOTE named a file that does not exist under changelog.d/; the real file (docs/architecture/key-files/engines-2-more.md) checked out current.

### Verification at 0cfe54a2f7

- Targeted lane: 287 pass, 0 fail across 15 files (each file alone on PGLite, Postgres and the Rust arms).
- Postgres battery (8 files): 119 pass, 0 fail. Rust single-user battery: 85 pass, 0 fail. Rust multi-user battery: 91 pass, 0 fail.
- coverage.test.ts 6/0 (putPage 1750); shadow-adapter-identity 29/0; typecheck clean; bun 1.4.4.
- All fixes have fail-first or mutant evidence under /var/tmp/mu-l4/evidence/a1-followup/ (pre-*/post-* files per finding).

### Honest limits

- The managed suites (extract-entities-managed) run the SQL arms only; the Rust addon is not exercised there. Disclosed, unchanged.
- The name guards changed scope after the ordered merge: the lane-authored delta (`git log/diff origin/rust-engine/multiuser..HEAD`) now carries the check, because the old range (7b24fb40ad..HEAD) includes the trunk's own history, which contains the lane owner's name in its messages and comments. The lane's own commits and delta are clean under the same word-boundary grep for the owner's name. Trunk-authored content was not edited.
- No push-triggered CI run exists on this branch: every push workflow in the repository fires only on master, and the PR-triggered ones need a PR this work order forbids. No workflow was dispatched or rerun. The local runs above are the evidence; the /ship receipt names them.
- The F5 residual (owner-only derived edge, bare-slug prose reference to a hidden source's page) keeps its Dec 15 follow-up for the extract and link-derivation owners; A2 (timeline naming) stays unauthorized.
- The final /ship on this head runs after this handoff update.

## 0f. Fix round under the 4:18 AM PST work order, 2026-12-07

This section supersedes 0e's landing lists. All A1 fixes, the MU master blockers F7/F8 and the stale-revision
rerun defect (T2) are fixed on the lane. No pass 4 ran; these fixes were authorized work-order items, not review rounds.
Pushed lane head: `9b8446c099a71d835367836223c50b2c40cb4aea`.

- A1 fixes (one commit each, fail-first): F1 `98be4dca54` (hidden/deleted stored spelling no longer stored on a
  stub), F2 `41864d025d` (default-federation change waits for a member's page write; the write locks default and
  its source rows first), F3 `1b4fa54e81` (owner-only publication reads the owner row under a lock), F4 `242a065821`
  (a purged private page's emptied-origin edge no longer answers backlinkCreated), F5 `681708ee23` (a hidden source
  is named in plain text, no link markup).
- Multi-user Rust race tests `aa3b45b95d`: real OCC races for ov#5, ov#4, p2#12, F2 and F3 over `gbrain config`
  routing, with both commit orders pinned. All passed at base: the store's read-set validation already catches them.
- B2 wrapper repair `fadcc6340a` (test only): the owner-change wrapper armed by sniffing an async stack frame fails
  under bun 1.3.14 and passes under 1.4.4 on every commit in the window; the wrapper now arms on the locked owner
  read itself and passes under both versions. Tests run under bun 1.4.4.
- F5 proof `098b080c07`: on every arm, the owner-only derived edge (bare-slug prose reference to a hidden source's
  page) never reaches a non-owner — no edge row, backlink, graph path, search hit or wanted-pages target; every
  hidden-page read is byte-identical to a missing slug; owner positive controls prove the filter is real. Residual
  named per the ruling: "owner-only derived edge (bare-slug prose reference to a hidden source's page), Dec 15
  follow-up for the extract and link-derivation owners". A2 (timeline naming) not authorized.
- MU master blockers fixed: F7 `45794f6dfd` (Rust probe serves the owner with the owner-only test off; the p2#17
  Rust filter removed; p2#17 passes on Rust after the fix) and F8 `29bad1bbfb` (a write-transaction read-back on
  Rust no longer applies the caller's read policy; a member a folder rule does not name creates its stub, the rule
  still decides readers). T2 `aaa6572b76` (a rerun of an entity's mention transaction starts from the revision the
  call read; the discarded attempt's revision is never kept).
- F3 gap (named per the ruling): the F3 Postgres exploit passes before the fix because the F2 lock already waits it
  out; F3's fail-first evidence is its mechanism pin (the owner read under FOR SHARE, red on all arms at base) plus
  owner-unchanged, owner-absent and opposite-order controls.
- T2 honest note: with a real OCC conflict under an open transaction, the multi-user Rust call already answered
  `updated` at base, because a mention step never moves the stub row's revision today and the suggested conflict key
  (the entity page row) is held by lockPageKeys for the whole transaction, so a concurrent writer waits rather than
  conflicts. The stale-revision defect is demonstrated where it bites (the attempt's own write moving the row), red
  on every arm at base, green after.
- Coverage guard repair `bd7be94ff5`: the lane's engine-parity files that open their own arms lacked rows in
  test/postgres-unit-arms.txt (extract-entities-review-fixes from 45794f6dfd, and member-write-rechecks since the
  lane created it). Both rows added; coverage.test.ts red at 098b080c07, green at bd7be94ff5 (6 pass, 0 fail).
  No other parity file lacks a row; no other Rust skip existed for F7.
- Changelog updated `9b8446c099`: the fixed items moved to Fixed; F6, F9, Astra-5 and the F5 residual keep Dec 15
  follow-ups; the landing rule records the F3 mechanism-pin basis and the bun version.
- Final verification at 9b8446c099: targeted lane 268 pass, 0 fail across 15 files (each file alone on PGLite,
  Postgres and the Rust arms); multi-user ambient Rust run 62 pass, 0 fail over the three lane parity files;
  coverage 6 pass, 0 fail; typecheck clean. Evidence: /var/tmp/mu-l4/evidence/a1-followup/ (lane-final*.txt).
  These counts aggregate the engine-aware cases; they are not 268 independent cases per arm.
- No push-triggered CI run exists on this branch (the repository's workflows do not fire on lane branches); no
  workflow was dispatched or rerun, per the standing rule. The local runs above are the evidence.
- Remaining by ID: A1 obligations from earlier rulings (ov#2, ov#3, ov#8, ov#4, ov#5, p2#5, p2#7, p2#12 are fixed
  on the lane; MU5 must verify them at its own gate). Dec 15 follow-ups: F6, F9, Astra-5, the F5 residual, and the
  other dated Known limits in the changelog. The item (b) publication change is due Wed Dec 9 (unchanged).
- Final /ship on this head runs after this handoff update; its receipt supersedes the 0e receipt for merge decisions.

## 0e. READY after the 4:02 AM PST documentation ruling, 2026-12-07

This section supersedes all earlier receipt, count and documentation-audit statuses below.
Final pushed head: `3afe138f7c77be2fe51e8013b7869f301571c9fc`.
Reviewed code head: `84c429c6227f1d5aecca2917b27af3dc21bf014c`.
Final head adds two authorized docs/comment-only commits: a8893cbc7d (+21/-8, three files), then
3afe138f7c (+5/-5, three architecture docs). No runtime code or assertions changed.

```text
SHIP_RECEIPT: pr=- head=3afe138f7c77 version=0.60.809.0 base=rust-engine/multiuser session_kind=unattended depth=full passes=3 blocking_found=68 deferred=34 rounds=3 dispatches=12
GSTACK_RESULT: skill=ship status=complete head=3afe138f7c77be2fe51e8013b7869f301571c9fc run=/var/tmp/mu-l4/ship6/final
DOCS_RESULT: ok status=current files_updated=0
```

The one authorized fresh real document-release audit (`mu-l4-docs-0402`) is current at the final head.
D1/D2 are fixed: managed creation/lowering refuses with managed_extract_stub_unavailable; new unmanaged stub
lowering/timeline/backlink runs inside import/fallback through afterSave; onWrittenStub handles existing targets.
Receipt now uses current targeted evidence: **246 pass, 0 fail, 0 skip over 15 files**. Full remote suite not run
(requires-remote true). This replaces the earlier receipt's historical 172/0 snapshot; no test rerun is claimed.
Ledger totals changed from 24 to 34 deferred because the ten Gemini entries now have explicit dispositions;
16 fixed and 19 noted include the final documentation correction and targeted record. Historical/unbound references: 43.
These totals are not a clean-review verdict. Claude seat remains **reader not run, quota**.

Final receipt-only targeted reader: gpt-6.2-astra via OpenAI/Codex at final head, verified clean, status done,
findings 2. T1 repeats Astra-5's 1,000-row receipt cap (Dec 15). Final targeted T3, enrichment-service.ts:653,
reports a duplicate managed timeline entry lowering an independently authored matching entry's trust tier.
This is the existing ov#12 trust-only limit (reader limits untouched); no runtime fix ran. Name it for the lane owner.

### T2 parity disposition

T2 is a **MU master blocker**, alongside F7/F8, before any MU PR carrying extract_entities opens.
Source comparison confirms different transaction behavior; no new live repro is claimed. onWrittenStub mutates
stub.revision before commit (enrichment-stub-write.ts:280). Multi-user Rust reruns the same callback after OCC
failure (optimistic-transaction.ts:278-288); the discarded revision then fails the next attempt's check (:266),
which can return null/skipped. PGLite and SQL run that callback once (pglite-engine.ts:1464-1479,
postgres-engine.ts:1097-1126, page-state/transactions.ts:302-307). Postgres routing retry applies only before the
callback enters. SQL/PGLite does not reuse that discarded callback revision; a failed transaction propagates its
failure instead. Require a fail-first all-arm retry/status test before fixing T2. No runtime change now.

### Landing lists

- A1 due Wed Dec 9, 2026, 6 PM PST: F1-F5, with each suggested fail-first test in section 0d; multi-user Rust
  tests for ov#5, ov#4, p2#12 accompany F2/F3. Earlier A1 obligations remain. A1 means fixed before MU5 opens to master.
- MU master blockers: F7, F8, T2, fixed before any MU PR carrying extract_entities opens. Remove the F7/F8 Rust-arm
  filter when fixed. T2 parity classification follows the explicit 4:02 AM ruling.
- Known limits due Dec 15, 2026: F6, F9, Astra-5/T1. Final targeted T3 is covered by ov#12 (trust only).
- F10 wording and D1/D2 are fixed. No pass 4, fix round, PR, workflow or trunk action ran.
- Named losses remain: 66-file helper-selection error (1130 pass plus 1 fail/1 error, no green rerun), the silent
  owner-overwrite guard/misattribution period, known trunk trust-write-gate-drift failure, SQL-only managed tests,
  Postgres-only lock tests and missing multi-user Rust race coverage. Full test evidence remains in sections below.

### Original 12 unrecorded ledger entries, now explicitly disposed

1. `adversarial-native/gemini-relay#1` (F1): deferred A1, Dec 9, 6 PM PST.
2. `adversarial-native/gemini-relay#2` (F2): deferred A1, Dec 9, 6 PM PST.
3. `adversarial-native/gemini-relay#3` (F3): deferred A1, Dec 9, 6 PM PST.
4. `adversarial-native/gemini-relay#4` (F4): deferred A1, Dec 9, 6 PM PST.
5. `adversarial-native/gemini-relay#5` (F5): deferred A1, Dec 9, 6 PM PST.
6. `adversarial-native/gemini-relay#6` (F6): deferred Known limit, Dec 15.
7. `adversarial-native/gemini-relay#7` (F7): deferred MU master blocker.
8. `adversarial-native/gemini-relay#8` (F8): deferred MU master blocker.
9. `adversarial-native/gemini-relay#9` (F9): deferred Known limit, Dec 15.
10. `adversarial-native/gemini-relay#10` (F10): fixed in docs/comment-only clarification.
11. `targeted#1` (prior targeted ledger, derived-gate.ts:68): deferred Astra-5/T1 Known limit, Dec 15.
12. `targeted#2` (prior targeted ledger, enrichment-stub-write.ts:280): noted T2, MU master blocker under the 4:02 AM ruling.

## 0d. Final pass 3, 2026-12-07, lane-owner ruling at 3:36 AM PST

This section supersedes 0c where it differs. No pass 4 and no new code-fix round are authorized.
Reviewed code head: `84c429c6227f1d5aecca2917b27af3dc21bf014c`, base `7b24fb40ad890e556d39db60d9b9f0510d4d469a`.
Final documentation/comment-only head: `a8893cbc7d9a4d94f86949f7e713b9d53945e5da`.
Delta: 3 files, 21 insertions, 8 deletions (changelog, owner.ts comments, member-write-rechecks comments).
Runtime code and test assertions are unchanged; an exact non-comment byte comparison passed.
Pass 3 is logged at the reviewed code head; its token is closed.
Astra model/provider: `gpt-6.2-astra` via OpenAI/Codex CLI, read-only.
Gemini model: `gemini-4-carbon`, read-only, relayed by the lane owner; harness `b362383b-ac5e-4579-abaa-ca74e58a3e89`,
revision `harness:b362383b-ac5e-4579-abaa-ca74e58a3e89:v2`.
Claude-family seat: **reader not run, quota**. Do not count it as a pass.

### Final documentation audit: BLOCKED

The mandatory real `/document-release` workflow ran as a fresh spawned read-only audit on final head
`a8893cbc7d9a4d94f86949f7e713b9d53945e5da`. It verified 42 candidate files, 84 commits and 820 hashes.
`DOCS_RESULT: ok status=blocked files_updated=0`. The existing receipt remains unchanged; it predates this
fresh audit and its `docs.status=current` is superseded by this blocked result. Do not call the lane READY yet.

Required factual corrections, not authorized as another lane commit under the one-commit wording ruling:
- D1: `docs/architecture/key-files/core-utilities-1.md:40` and `docs/architecture/canonical-writers.tsv:125`
  describe managed new-stub creation/lowering. Current code refuses non-null managed stubs with
  `managed_extract_stub_unavailable`; use `put_page`, then retry the existing page.
- D2: `docs/architecture/key-files/core-utilities-1.md:41` and `docs/architecture/system-of-record.md:248-249`
  imply that a new stub's timeline/backlink runs later through `onWrittenStub`. Current code uses `afterSave`
  in the same import/fallback transaction; `onWrittenStub` applies to an existing target.
- Audit artifact: `/var/tmp/mu-l4/ship5/docs-release/document-release-output.txt`.
  Validated result: `/var/tmp/mu-l4/ship5/docs-release/result/mu-l4-final-docs-20261207-result.json`.
  No file or receipt was changed by the audit. The lane owner must rule on these documentation corrections.

### Receipt and final targeted gate read

The real `/ship` writer produced the receipt at the final head. The docs-only commit is fast-forward pushed.
No PR, merge or workflow operation occurred. No runtime change or test assertion changed after the reviewed code head.

```text
SHIP_RECEIPT: pr=- head=a8893cbc7d9a version=0.60.809.0 base=rust-engine/multiuser session_kind=unattended depth=full passes=3 blocking_found=68 deferred=24 rounds=3 dispatches=12
GSTACK_RESULT: skill=ship status=complete head=a8893cbc7d9a4d94f86949f7e713b9d53945e5da run=/var/tmp/mu-l4/ship5/final
```

- Receipt totals are historical review-ledger aggregates: 68 blocking found, 15 fixed, 24 deferred, 18 noted,
  12 unrecorded, 31 unbound historical entries. Do not describe these as 68 resolved findings or as clean review.
- Receipt-only targeted reader: `gpt-6.2-astra` via OpenAI/Codex, read head `a8893cbc7d9a4d94f86949f7e713b9d53945e5da`,
  tree `89d5f6db6e53455c13a9a1b97b8b675edeca5920`; real dispatcher status done, findings 2. This is not pass 4.
- Targeted T1: `src/core/trust/derived-gate.ts:68:gate`, same 1,000-row receipt cap as Astra-5, Dec 15 follow-up.
- Targeted T2: `src/core/enrichment-stub-write.ts:280:gate`, a Rust-store transaction retry can retain a discarded
  attempt's revision and incorrectly report an entity skipped. Named runtime item for the lane owner; not fixed.
  The ruling authorizes no runtime change. Both findings are outside the docs delta; no wording fix or amend ran.
  Approval records: `a-a9848eebfdc8`, `a-1ebae2954a72`.
- Receipt and local full verification use different counts. Latest targeted lane: 246 pass, 0 fail over 15 files.
  Receipt serializes a historical gate input of 172 pass, 0 fail across 13 files from `.gstack/tmp/ship-gate.json`.
  That snapshot predates the latest 246/0 evidence and was not replaced in the finalized receipt. Full remote suite
  not run (`requires-remote: true`). Retain this distinction; do not claim all tests green.
- Evidence for the reviewed code and the docs-only classification remains in `/var/tmp/mu-l4/`; no rerun is claimed
  for comment-only changes. The full helper-selection run and trunk drift check remain named losses.

### Landing lists and dates

- A1 means fixed before MU5, the multi-user privacy PR, opens to master. Add F1, F2, F3, F4, F5 and their
  suggested fail-first tests below. Due Wed Dec 9, 2026, 6 PM PST. Add multi-user Rust (`GBRAIN_RUST_MULTIUSER=1`)
  tests for ov#5, ov#4 and p2#12 next to F2/F3, same deadline. PGLite and single-user Rust serialize writes;
  multi-user Rust uses OCC read-set validation and retries. Earlier statements that all Rust writes serialize are wrong.
  The Postgres-only lock tests do not prove the multi-user Rust races safe.
- Earlier A1 obligations ov#2, ov#3, ov#8, ov#4, ov#5, p2#5, p2#7, p2#12 remain; do not treat WEAK verdicts as full fixes.
- MU master blockers F7/F8 are parity breaks: fix before any MU PR carrying `extract_entities` opens.
  Remove the Rust-arm filter at `test/engine-parity/extract-entities-review-fixes.test.ts:137` when fixed.
- Dated Known limits F6, F9 and Astra-5: follow-up due Dec 15, 2026. New code fixes do not belong to this lane now.
- F10 is corrected in a single documentation/comment-only delta. No assertions or runtime logic change.
- Named verification loss: the 66-file run selected `test/helpers/rust-multiuser-owner-child.ts` without arguments.
  It reports 1130 pass and 1 fail/1 error; no green rerun is claimed. The earlier silent guard/misattribution loss remains in 0c.
- Counts at the reviewed code head remain 246 pass/0 fail across 15 targeted files, aggregated across generic and
  engine-aware cases; not 246 per arm. Managed tests cover SQL arms only. No test rerun is claimed for the comments-only delta.
  The known `trust-write-gate-drift` check still fails. Raw gate wrapper success is not full check success.

## Gemini findings

F1 MUST-FIX A1: src/core/ops/extraction.ts:97,349-353 storedSourceSlug -> src/core/persistence/legacy-slug-put.ts:76-81 storedWriteSlug reads includeDeleted:true without remoteTargetHidden. Hidden or deleted legacy-spelled Notes/Secret-Clip leaks via stub frontmatter.source and timeline. Introduced p2#11 67d2e90b2d. Suggested fail-first: hidden Notes/Secret-Clip readable_by alice-example; bob-example extracts with that source_slug; stub stores notes/secret-clip exactly as on empty brain.

F2 MUST-FIX A1 (Postgres): page-visibility.ts:247-251,417-422 folderReadersStillHold -> defaultSourceMemberWriter -> source-resolver.ts:1005-1007,1075; commands/sources.ts:1145. sources federate default locks all source rows but misses newly registered fresh. Member write on fresh reads default unlocked and commits with no readable_by. Suggested fail-first: pause federate default after replaceSourceConfig('default'), register fresh federated, bob-example extracts on fresh, release; write waits/refuses revision_conflict with no unstamped page.

F3 MUST-FIX A1 (Postgres): page-visibility.ts:261-263,446-452,472-474. storedOwnerSpeaksForItself(:451) unlocked; p2#12 7a84895c00 added lock:true only at248. Former owner writes new isolated owner_only source during setOwner/clearOwner. Suggested fail-first: pause setOwner('alice-example') after setConfig, register isolated fresh owner_only, bob-example extracts, release; waits/refuses page_not_found, nothing saved.

F4 MUST-FIX A1: enrichment-service.ts:667-670 backlinkCreated bare origin_page_id IS NULL lacks link_source IN ('markdown','wikilink-resolved'), compare derived-links.ts:126/list-reads.ts:114. Purged private third page frontmatter edge ON DELETE SET NULL (page-purge.ts:579) leaks; owner manual edges match. Suggested fail-first: managed test:604 purge private/third with delete_page purge:true before member call; backlinkCreated false.

F5 MUST-FIX A1 (= Astra2): enrichment-service.ts:418,430,584 sourceLinked tests sourceRedacted only, ignores sourceHidden; use !sourceUnlinkable(opts). Hidden markup becomes edge through extractManagedStaleLinks links-maintenance.ts:144 or autoLinkTrusted page-prepare.ts:1323,1331. Suggested fail-first: member extracts managed people/cedar-example with hidden meetings/private source, run extractManagedStaleLinks(engine); no ]( in timeline and 0 edges to meetings/private.

F6 SHOULD-FIX: enrichment-stub-write.ts:249,268-286 CHECK_FAILURES 2-code denylist swallows rust_store_unreadable, timeout, engine_closed, engine_capability_missing as page_not_found. Suggested fail-first: throw opError('rust_store_unreadable') from readPageHiddenFromCaller after lockPageKeys; call fails with that code.

F7 SHOULD-FIX PARITY BREAK: rust-engine/store-members/page-visibility.ts:114-120 readWriteVisibilityProbe wipes owner without ownerOnly:'off' (compare73-76 and engine-sql/page-visibility.ts:95; extract_entities not OWNER_PRIVATE_WRITES authority.ts:43). Owner extracts existing page in owner_only source: SQL updated vs Rust skipped/page_not_found. Hidden by backend !== 'rust' filter test/engine-parity/extract-entities-review-fixes.test.ts:137. Suggested fail-first: owner bob-example on owner_only SRC, all arms updated/timelineAdded/backlinkCreated true.

F8 SHOULD-FIX PARITY BREAK: enrichment-stub-write.ts:159-162,175-176,231 vs rust-engine/store-members/pages.ts:31. Member excluded by folder rule gets created SQL vs internal_error Rust (excludePrivate forced in readPageSnapshot). Tests PGLite only. Suggested fail-first: people/* rule only alice-example and owner; bob-example extracts on all arms; byte-identical status/page state.

F9 SHOULD-FIX: enrichment-service.ts:365-371,382-429 followRetirement reread falls through CREATE when live.slug deleted mid-call. Managed privatized live.slug fails batch page_not_found. Suggested fail-first: retired people/old-kim -> people/canonical-kim; soft-delete canonical in readRetirementHop wrapper; retired_page_unfollowable/nothing written.

F10 NOTE: changelog line25, owner.ts:159, member-write-rechecks comments310,667,904,964 wrongly say Rust serializes writes. Multi-user GBRAIN_RUST_MULTIUSER=1 uses optimistic transactions (optimistic-transaction.ts:5-10); lockAllSourceRows and getConfigValues forShare no-op; OCC read-set validation occ_kv.rs:5-17. ov#5, ov#4, p2#12 have no multi-user test.

## Pass2 verdicts (all eight)
CONFIRMED p2#7, p2#18, p2#20.
WEAK p2#5 -> F4.
WEAK p2#12 -> F2/F3.
WEAK p2#14 -> Astra5, FLAG_LOOKUP_LIMIT1000 derived-gate.ts:56,68-71.
WEAK p2#17 -> F6; Rust filter hid F7.
WEAK p2#11 -> F1; readableSourcePageId extraction.ts:368-370 checks row.id not revision.

## Astra verdicts
1 ALREADY COVERED ov#1 NOTE.
2 CONFIRMED MUST-FIX = F5.
3 ALREADY COVERED ov#14 NOTE.
4 ALREADY COVERED ov#11 NOTE.
5 CONFIRMED SHOULD-FIX: 1000-row receipt cap affects batch callers timeline-projection.ts:60-61, extract-timeline-from-meetings.ts:191-192,492-493.


## 0c. Update, 2026-12-07 (Mon Dec 7), second fix round

This section supersedes sections 0b, 0a and 0 where they differ. Verification is complete as listed below; /ship is blocked before pass 3.

- The lane owner's 12:59 AM PST ruling authorizes the last fix round, then whole-range pass 3 and the receipt.
  There is no pass 4. Any new must-fix from pass 3 becomes a dated Known limit, and an A1 entry if privacy-relevant.
- Pushed lane head: `84c429c6227f1d5aecca2917b27af3dc21bf014c`. Plain commits since 18cd16ffae:
  d83c9d2b98 p2#14 Rust flagged timeline receipt; 7b16cdbc48 p2#17 retryable identity error;
  12ceaecac5 p2#5 managed edge origin; c985159119 p2#7 purged alias; a12fd837a3 p2#18 managed earlier entries;
  a3ed36dce2 p2#20 local deleted-source backlink; 67d2e90b2d p2#11 mixed-case/redacted trust lookup;
  7a84895c00 p2#12 owner change on a newly registered source; b2d6388260 managed link-markup test;
  84c429c622 changelog corrections, A1 additions and test loss.
- **A1 means fixed before the multi-user privacy PR (MU5) opens to master.** Keep ov#2, ov#3, ov#8, ov#4,
  ov#5 and add p2#5, p2#7 and p2#12. The latter three are fixed in this round, due Wed Dec 9, 6 PM PST.
  Pass 2 rates ov#12 not privacy-relevant: "trust tier only; reader limits are untouched". It is not A1.
- Every fix has fail-first evidence in `/var/tmp/mu-l4/evidence/ship2fix/`. p2#14 fails first on the Rust arm,
  then passes on all three arms. p2#12 fails first on Postgres: the former owner's page lands with no reader
  limit without waiting; after the fix it waits and is refused with revision_conflict, with no page saved.
- ov#5, the ov#4 lock test and p2#12 are **Postgres-only**: PGLite and the Rust store take one write at a time,
  so these tests require two Postgres connections to expose the interleaving.
- The managed link-markup test now directly checks a member key under redact. Forcing linked markup makes
  it fail on markup; the real code passes on PGLite and Postgres. The no-backlink assertion is not fail-first.
- p2#4 is now a Known limit: an existing page's timeline entry has no source-page provenance. It is undated.
  p2#16 is a note only: the maintenance fallback saves the page/version/receipt without a belief-event append.
  The existing fallback Known-limit bullet already covers this audit gap; no extra fix was authorized.
- **Recorded loss:** the plain-member-writes owner-overwrite guard checked nothing from 0274c892a1 to
  18cd16ffae. The race no longer opened its awaited transaction, so it never made the owner's save on any arm.
  The earlier "1 fail" was misattributed to trust-write-gate-drift. 18cd16ffae repairs the race; mutation evidence
  shows the repaired test detects a weakened revision guard. The changelog records the same loss.
- Disclosures: the S seam and ov#9 no-backlink assertion remain as recorded in 0b. p2#17 runs only on SQL arms:
  Rust skips an owner's call on its owner-only source as page_not_found before the transaction; not investigated.
  p2#7 wraps resolveSlugWithAlias to time the purge; p2#11 wraps readPageHiddenFromCaller for the page swap.
  p2#12 registers the source through a harness fixture and pauses a real owner change through setConfig; pending
  page projections are drained first so an unrelated source lock does not mask the race. The owner-only check
  and labelled-only race on a newly registered source are not covered. A-X2 read-back remains undone;
  managed tests do not run the Rust addon; the B2 Postgres flake remains disclosed.
- The related owner run reports 1130 pass, 5 skip, 2 todo, 1 fail and 1 error across 66 files. The sole error is
  a harness selection error: the list included test/helpers/rust-multiuser-owner-child.ts without its required
  arguments. No test assertion failed. Do not report this run as green.
- Verification at 84c429c622: targeted lane 246 pass, 0 fail across 15 files; member-write-rechecks 33/0;
  managed 48/0 on SQL arms (PGLite-only 24/0); tally 8/0. Typecheck, both size checks, JSONB, regen-all,
  behavior-changes and public-surface pass. All 32 spy files pass. The gate wrapper returns 0 but its
  trust-write-gate-drift constituent returns 1 (known stale exemption at trunk); do not call all gates green.
  Full gate output: `/var/tmp/mu-l4/final/run4-84c4.out`. Lane totals aggregate engine-aware tests and generic
  tests; they are not 246 independent cases on each engine.
- /ship pass 2 is logged at 84c429c622 with the 12:59 AM ruling. The source serialization follows pass 1:
  `relayed:LANE-4:0059-PST`; every reason preserves the original source reference verbatim. No pass 3
  reader was dispatched. The planner selects native `anthropic/claude-opus-5-5`; this machine has no Claude
  CLI, and the session access catalog has no matching Anthropic credential. The host subagent interface cannot
  select or verify its model ID. Using the host default would violate the ruling to pin every reader. The GPT
  reviewer `gpt-6.2-astra` is available but does not replace the required native reader. No receipt and no PR.
- Item (b), one publication per name, is still due Wed Dec 9. Derivation stays internal; refuse or ignore a caller
  derivation with a test; remove the guard; obtain Minder's read and a different-family review. At READY, the
  lane owner starts the separate Gemini review; Fable stays pending.

## 0b. Update, 2026-12-06 about 11:35 PM PST (Sun Dec 6)

This section supersedes sections 0a and 0 where they differ.

- Lane head on origin: `vorflux/m8-m9-extract-stubs` = `18cd16ffae8d1491b794aacf004927b5cd3a0a5a` (8 plain commits on
  f9be723259, fast-forward pushes). The lane owner's ruling on /ship pass 1 (10:20 PM PST; exact words
  in `/var/tmp/mu-l4/ship2/ruling-2220.txt`) is applied:
  - Fixed, each with its own fail-first test in test/engine-parity/member-write-rechecks.test.ts: S (stale refusal
    after a Rust retry), ov#17 (storage error read as page_not_found), ov#9 (redacted source slug picks the trust
    source), ov#5 (federating default now takes every source row), ov#4 (`gbrain config set|unset
    access.owner_member` now runs setOwner/clearOwner). Evidence: `/var/tmp/mu-l4/evidence/ship1fix/pre-*.txt`.
  - Changelog: B2 Fixed bullet corrected; Known-limit bullets with a Dec 15 follow-up for ov#2, ov#3, ov#8, ov#6,
    ov#12, ov#16; a Known-limit bullet for ov#10; notes for ov#1, ov#7, ov#11, ov#13, ov#14, ov#15.
- **Landing rule A1 (the lane owner's ruling):** no multi-user PR to master may carry a deferred privacy must-fix.
  ov#2, ov#3, ov#8, ov#4 and ov#5 must be fixed before the multi-user privacy PR opens to master (ov#4 and ov#5 are
  fixed on the lane; keep them). The same applies to ov#12 if a second /ship read rates it privacy-relevant.
- Verification at f493638a24 (`/var/tmp/mu-l4/final/run4.out`): typecheck, size, jsonb, behavior-changes,
  public-surface clean; targeted lane 230 pass, 1 fail (trust-write-gate-drift, red at trunk); extract-entities-managed
  42/0; member-write-rechecks 29/0 (PGLite, Postgres, Rust arm); config tests 166/0. regen-all was stale (flag
  registry), fixed in 6d5ae6a902.
- Correction: the "1 fail" in the targeted lane at f9be723259 (section 0a) was NOT trust-write-gate-drift. It was
  test/engine-parity/plain-member-writes.test.ts, broken by the lane since 0274c892a1 (the owner-overwrite race no
  longer fired). 18cd16ffae rewrites it to race an existing page; a mutation run shows it guards the revision check.
  Targeted lane at 18cd16ffae: 231 pass, 0 fail (`/var/tmp/mu-l4/final/lane-18cd.log`). trust-write-gate-drift is a
  separate file, red at trunk.
- Disclosures: the S test forces a rerun by wrapping the outermost transaction (a seam); the ov#9 no-backlink
  assertion is not fail-first (only the tier part is); the ov#5 test and the ov#4 lock test are Postgres-only.
- /ship second pass at 18cd16ffae: BLOCKED, no receipt. Pass 2 (whole range 7b24fb40ad..18cd16ffae) found new
  blocking items no ruling covers (`/var/tmp/mu-l4/ship3/p2/pass2-findings.md`): privacy 5-origin-edge (managed
  backlinkCreated does not check the edge's origin page), 7 (purged alias target slug reused, race), 12-owner
  (source registered during an owner change; not in the landing rule list); non-privacy 14 (recordTimelineFlag uses
  executeRaw, which the Rust store lacks, so a flagged mention fails the name; traced only), 17 (stub-write treats
  access_identity_unavailable as a refusal), 18 (managed stub refusal drops earlier names' timeline bullets; Fixed
  bullet overclaims), 20 (local caller backlinks a deleted source page; changelog says it does not), 11 (mixed-case
  source slug gets tier unknown); notes 4-residual, 16. Pass 2 rates ov#12 not privacy-relevant. The pass-2 review
  token is open in p2/token; next step after a ruling is to log the pass-2 row.
- Next: item (b), one publication per name, due Wed Dec 9 (terms from 10315530 unchanged: derivation internal only,
  refuse or ignore a caller `derivation` with a test, remove the guard, Minder's read and a different-family review).

## 0a. Update, 2026-12-06 about 10:25 PM PST (Sun Dec 6)

This section supersedes section 0 where they differ.

- Lane head on origin: `vorflux/m8-m9-extract-stubs` = `f9be7232599c94b3d8c43d773587daa7e57f604c`
  (29 plain commits on 4ff8cc2cc1, fast-forward pushes only). B2, C2, D2 and F2 are fixed, each with a
  fail-first test; the atomic unit is one name; a managed brain refuses a name that needs a new page with
  `managed_extract_stub_unavailable` until one publication per name lands (item (b), due Wed Dec 9, not started).
- Cross-family review: `gpt-6.2-astra` only, twelve rounds; every failing case it found is a test. The other two
  reviewers wait on the owner, so the state is "fixes done", not READY.
- Verification at f9be723259 (`/var/tmp/mu-l4/final/run3-f9be.out`): typecheck, size, jsonb, regen, behavior-changes,
  public-surface clean; targeted lane 224 pass, 1 fail (trust-write-gate-drift, red at trunk: stale exemption for
  src/core/embed-facts.ts); extract-entities-managed 42/0; member-write-rechecks 23/0 (PGLite, Postgres, Rust arm).
- /ship at f9be723259 is blocked at pass 1 (`/var/tmp/mu-l4/ship2/pass1-findings.md`): 18 blocking findings need a
  fix or an owner ruling in the owner's own words before the receipt. No receipt yet. The base was not merged (lane
  rule); rust-engine/multiuser is 65 commits ahead.
- Residuals to disclose: see the changelog fragment's Known limit list, plus: the A-X2 read-back after reopen (CLI and
  remote MCP) is not done; the managed tests do not run the Rust addon; a one-off B2 Postgres flake in
  member-write-rechecks ("an owner change waits for a member's page write ...", fired:false) did not repeat.
- Lesson: a page and the revision that judges it must come from one snapshot read; two separate reads let a page
  that only one read saw slip past the visibility check.

## 0. Update, 2026-12-06 about 2:35 PM PST (Sun Dec 6)

This section supersedes sections 1 to 5 where they differ. The rest is history.

- Lane head on origin: `vorflux/m8-m9-extract-stubs` =
  `4ff8cc2cc1c34ad6c89d2bba0fb57ad402a6ce50`. Plain pushes, no force, no rebase.
  - `0023e57d2e`: merge of `rust-engine/multiuser` `7b24fb40ad` (`--no-ff`).
  - `3f7fcfd0d5`: section 4 item A (removed folder rule, put_page and stub path). Done Sun Dec 6.
  - `6e0b80abdd`: section 4 item B (later steps follow the saved row id, not the name). Done Sun Dec 6.
  - `cd4fca390a`: stdio members checked, fallback keeps the deleted page's version, no save without a readback.
  - `c1840156ac`: no timeline entry or backlink after a grant is revoked.
  - `c7363dc316`: test-only fix, the stdio test also passes alone.
  - `07677199b8`: stdio writers reached through the running server are checked.
  - `823949a7d3`: changelog lists the open items below.
  - `4ff8cc2cc1`: docs only: writer count fix and the final review's open items.
- No PR is open. Open one only when the coordinator asks. The owner reviews it
  the same day as the privacy and access reviewer.

### Open must-fix items before the multi-user master PR (one follow-up, due Tue Dec 15)

These do not block the lane push. Each needs a fail-first test; the privacy
reviewer reviews the fix.

| Name | What | Where |
|---|---|---|
| B2 | A source federated while put_page or name extraction saves a member's new page can leave the page with no reader limit: both decide readers only before the save. Also: a source made owner-only during the save is not checked again at commit (final-review p3#4, folded in by the coordinator's 2:25 PM PST ruling). Fix put_page and the stub path together; fail-first on PGLite, Postgres and Rust. | `src/core/enrichment-stub-write.ts` (stubWriterReaders), put_page preparation |
| C2 | When name extraction finds an existing page, the timeline entry and backlink are written by slug with no revision or grant recheck. Same on trunk `7b24fb40ad`. | `src/core/enrichment-service.ts` existing-entity path (`stub` null) |
| D2 | The backlink checks only one end (`sourceHidden` is read once before the batch), and `backlinkCreated` can tell the caller that a page it cannot read exists. Same on trunk. | `src/core/enrichment-service.ts` backlink step |
| F2 | Name extraction stores the caller's context without `screenWriteSecrets`, so a credential in that text can be saved and sent to the embedding provider when the brain blocks or redacts secrets on write. Same on trunk (`enrichment-service.ts` called `importFromContent` unscreened). Final-review p3#1; the coordinator's 2:25 PM PST ruling. | `src/core/enrichment-stub-write.ts` stub import, `src/core/enrichment-service.ts` |

### Named notes (no fix in this lane)

| Name | What | Follow-up |
|---|---|---|
| A (round-1 #2) | A streamed upload over the size limit does not recheck the folder rule at the save (upload-streamed and ingest-capture paths). | existing named note |
| B (round-2 #4) | A member's new page under a folder rule that leaves the member out is saved but not readable by that member (`page_not_found`); put_page does the same. No leak. | with B2, Tue Dec 15 |
| E (round-1 #8) | The direct-write fallback adds no `page.published` row. | Tue Dec 15 |
| Note C | A `markBeliefCommits` failure in `withUnmanagedBeliefs` (`import-file.ts:877`) makes the fallback hit `revision_conflict`, reported as a create race. | Tue Dec 15 |
| D (final-review p3#8) | A failed `verifyPageReadable` read-back falls through to the direct-write fallback. Same on trunk. | beside E, Tue Dec 15 |
| E2 (final-review p3#11) | A purge between plan and fallback makes `createVersion` throw an untyped error (`page-state/versions.ts:61`), which stops the batch. Lane code; no leak. | typed race code in the Tue Dec 15 follow-up |
| Managed path | On a managed brain, name extraction lowers trust by slug in `writeManagedEntities`, and a same-name race stops the whole call. | changelog Known limit |

Refuted: round-1 #4 (incarnation sampled per name). Receipt reason: the caller
holds the grant for that source id, and a later put_page would write the same page.

Refuted: final-review specialist#1 (Postgres deadlock between a stub write and a
folder-rule change). Receipt reason: lock order is source then policy, the same
as put_page.

### Docs fix after the final review (4ff8cc2cc1, 2026-12-06 about 2:35 PM PST)

The /ship docs audit found that `docs/architecture/system-of-record.md` gave the
stub file 1 direct writer; the code has 2 (`createVersion`, `putPage`, added in
`cd4fca390a`). `test/write-attribution-legacy.test.ts` failed at `823949a7d3`
and passes at `4ff8cc2cc1`. The coordinator ruled both edited paths (that doc and
the changelog fragment) as disclosed notes at 2:42 PM PST; one targeted reader
then read the final head (not a review round).

Lesson: run the test-pinned docs audit (and the tests that read docs, such as
`test/write-attribution-legacy.test.ts`) before the final review, so a doc-count
fix does not land after it.

### Read-only final review (pass 3, 2026-12-06 about 2:10 PM PST)

/ship ran one read-only final review of the whole PR at `823949a7d3` (allowed
after round 2 fixed code; no fix round). 13 findings: 1 refuted (specialist#1),
1 noted (red-team#1), 11 from the outside voice. The coordinator ruled them at
2:25 PM PST: p3#1 = F2; p3#4 into B2; p3#8 and p3#11 named notes above; the
rest repeat earlier rulings (p3#2 = B2, p3#3 = streamed note, p3#5 = C2,
p3#6 = D2, p3#7 refuted, p3#9 = published-ledger note, p3#10 = Note C).

## 1. Current state

- The extract_entities member-stub work is shipped to its lane branch and is
  NOT in any trunk yet.
  - Branch `vorflux/m8-m9-extract-stubs`, pushed head
    `23610edb6abff68ec6eb964c165f69bae24f851e` (tree `42d4cab9eb`).
  - The push was a plain fast-forward from `11326280a2`.
  - The /ship run `ship-20261206T112749-dd3224` finished:
    `GSTACK_RESULT: skill=ship status=complete head=23610edb6abf...`.
  - Receipt line: `SHIP_RECEIPT: pr=- head=23610edb6abf version=0.60.809.0
    base=vorflux/l4-final session_kind=unattended calls=198 depth=full passes=5
    blocking_found=35 deferred=0 rounds=5`.
  - No PR is open. Open one only when the coordinator asks.
- Base of the branch: `vorflux/l4-final` = `e373bd9b59`.
  - `rust-engine/multiuser` is now `7b24fb40ad`, 3 commits ahead of
    `e373bd9b59`: `a9d3c40d2d` (doctor link-extraction backlog),
    `0b73f46452` (merge of `e373bd9b59`) and `7b24fb40ad` (the owner-only
    read fix for the household self-check red).
  - `git merge-tree --write-tree HEAD origin/rust-engine/multiuser` is clean,
    and the two sides change no common file.
- Plan of record: approval `a-75ff3b16d012` (owner plan approval, recorded
  with gstack-approvals).

## 2. Branches and heads (origin, 2026-12-06)

| Branch | Head | In rust-engine/multiuser |
|---|---|---|
| vorflux/l4-final | e373bd9b59 | yes (merge 0b73f46452) |
| vorflux/l4-final-wip | e373bd9b59 | yes |
| vorflux/l4-port0 | fb89f44245 | yes |
| vorflux/l4-ci-http-gates | 698dfba701 | yes |
| vorflux/m8-m9-extract-stubs | 23610edb6a | no |
| vorflux/handoff-mu-l4 | this commit (parent 23610edb6a) | no, handoff only |
| rust-engine/multiuser | 7b24fb40ad | (trunk) |

Local worktrees on the old machine (gone with it): `/code/garrytan/gbrain-l4f`
on `vorflux/l4-final-wip`, `/code/garrytan/gbrain-m8m9` on
`vorflux/m8-m9-extract-stubs`.

## 3. Next step for the successor: base plan before any PR

1. Merge `origin/rust-engine/multiuser` (`7b24fb40ad`) into
   `vorflux/m8-m9-extract-stubs` with one plain `git merge --no-ff`.
   Never rebase. Never force-push.
2. Run the gate again (section 8) at the merge head.
   The household self-check red (section 6) must then pass.
3. Open the PR against `rust-engine/multiuser` only when the coordinator asks.
   Use gstack /ship for the PR. The master PR is a separate later step.

## 4. Must-fix before the master PR (due Tue Dec 15)

These do not block the lane push. They block the multi-user master PR.

- **A. Removed folder rule, labelled-only member, non-default source
  (privacy).** On a non-default source, the labelled-only member check passes
  because a folder rule lists the member. The default-source writer helper
  returns null there, so the in-transaction authority check does not look at
  the rule again. If the rule is removed during the call, the stub lands with
  no reader limit. Base put_page has the same gap: it checks only at
  preparation (`src/core/persistence/page-prepare.ts:1290` on `e373bd9b59`).
  - Fix: re-check the folder rule inside the write transaction, for put_page
    and for the stub path (`src/core/enrichment-stub-write.ts` near line 199).
  - Fail-first test on PGLite, Postgres and Rust.
  - Due Tue Dec 15, with note A's follow-up (section 5).
  - Docs owed with it: the changelog fragment line "If the folder rule that
    decides who reads a member's new page is removed while name extraction
    saves it, the call now refuses" is true only for the folder-writer case.
    Correct it when the fix lands (or narrow it before the master PR).
- **B. Trust and source-link step finds the page by name again.** After the
  commit, the derived-page trust step and the source links look the slug up
  again. An owner who replaces the stub with a private page in that window
  can get the lowered trust and the source links on that page. The base does
  the same lookup (`src/core/enrichment-service.ts:364` on `e373bd9b59`).
  - Fix: carry the saved page's id, not its name, into the trust and links
    step, in the base path and the stub path
    (`src/core/enrichment-stub-write.ts:137`,
    `src/core/enrichment-service.ts:387`).
  - Fail-first test. Due Tue Dec 15, with the item-4 follow-up.

## 5. Named notes and follow-ups (all due Tue Dec 15 unless stated)

Each note is a recorded ruling (gstack-approvals, file
`~/.gstack/projects/garrytan-gbrain/approvals/vorflux-m8-m9-extract-stubs-24ddc9aaa1.jsonl`
on the old machine; the receipt's `ruled_notes` holds the same rows).

| Name | What | Base has the same gap at (e373bd9b59) | Follow-up |
|---|---|---|---|
| Note A | Owner change during the call can leave the former owner's stub with no reader limit | page-prepare.ts:1244 | Tue Dec 15, fix both paths |
| Note B | A page created and deleted during the call can come back; the pinned deleted-slug rule covers it | n/a | none (ruled no follow-up) |
| Note C (timeline/backlinks) | Timeline and backlink writes after an access change; the read-path test passes | n/a | Tue Dec 15 |
| Item 4 | If saving the source link fails, the stub stays and later source trust drops do not reach it | enrichment-service.ts:360-364 | Tue Dec 15, fix both paths |
| B-new | One call can write names into two versions of a source if the source is replaced and the key granted again between names | enrichment-service.ts:360 | Tue Dec 15 |
| C-new | The direct-write fallback screens text before NUL bytes are removed | enrichment-service.ts:376 | Tue Dec 15 |
| Blocker 3 | A member disabled during the call can still save | put_page has the same gap | Tue Dec 15 |
| Pass-5 C | A failed database step after the import (`markBeliefCommits` in `withUnmanagedBeliefs`, `import-file.ts:877`) makes the fallback hit a revision conflict, reported as a create race (remote: skipped/page_not_found; local: revision_conflict). The stub exists with the right readers and markers; the timeline entry and source links are skipped; a rerun adds the timeline entry. No privacy or data loss. | base skipped the trust step on its fallback too | Tue Dec 15 |
| Managed-race loss | On a brain with managed persistence, a page saved at the same name while name extraction runs still stops the whole call with a refusal, as before (changelog "Known limit") | same as base | Tue Dec 15 (proposed date; confirm with the coordinator) |

Pass-5 outside-voice items #2 and #4 are repeats of notes B and B-new.

## 6. Gate results at 23610edb6a (before the multiuser merge)

- Full unit (`bun run test`, `GBRAIN_TEST_SHARD_TIMEOUT=14400`):
  73615 pass, 51 fail, 1391 skip, 11584 s.
  - Every fail also fails at base `e373bd9b59`, or is the embed-facts
    write-gate exemption that trunk dropped in `bcac1512c7` (rust-engine/main).
  - Base-red files, same counts at head and base: effect-git-secret-gate,
    facts-rest-sites-sql-pin, owner-widening-census-gst3058,
    mcp-param-naming-b5, doctor-purge-mirror-cap,
    doctor-secret-store-read-failure, doctor-hot-checks-golden,
    doctor-content-golden, setup-codex-bare-path,
    extraction-lag-statement-budget-10994, multi-writer-cases,
    multi-source-drift-archived-source, legacy-token-grant-conversion,
    contacts-phone-only-groups-6324, migrations-above-master-v334,
    persistence-journal-statements, test-reads-source-smell,
    sync-partial-clone-2331, link-typing-units-subsets (base skips it without
    an evals dir; with `GBRAIN_TEST_TYPING_EVALS_DIR` set the base gives the
    same 2 fails).
  - The first full run used the old 9000 s shard timeout and was killed at
    the 2 h job cap; the second used 14400 s.
- Self-check mode proof: 2 pass, 0 fail.
- Self-check shard 1 of 2: 1 fail,
  `test/engine-parity/member-writes-hidden-entities.test.ts`
  (`access_self_check_mismatch`, first difference at `$.ownerOnly`,
  household_add/household_mark). Trunk-owned; fixed by `7b24fb40ad`, which the
  base does not contain.
- Self-check shard 2 of 2: 1 fail,
  `test/engine-parity/member-writes-on-hidden-pages.test.ts` ("put_page over
  the page on a private page the member cannot read",
  `unpinned: executeRaw@src/core/persistence/page-visibility.ts`). Trunk-owned.
- Serial reruns, head and base the same: rust-access-derive 17/0,
  rust-access-record 10/0, rust-access-selfcheck-mode 2/0,
  rust-owner-ipc-remote-check 11/0, rust-session-owner-reads 4/0,
  dispatch-response-meta 6 pass 1 fail ("clean miss -> second block says
  retrieval healthy", trunk-owned).
- Path-pin sweep: 24 of 25 pass; the fail is the embed-facts exemption.
  The 25: write-attribution-legacy, import-private-hold-callers-7897,
  drain-lease-key-share-7442, page-row-deleters-guard-6712,
  readiness-advice-lint, receipt-coverage, refresh-barrier-state-audit,
  remote-read-floor, rust-multiuser-switch-callers, rust-raw-sql-inventory,
  telemetry-capability-refusal, write-refusals-coverage,
  trust-write-gate-drift, coordinated-write-census, write-attribution-misc,
  canonical-writer-inventory, write-attribution-facts-takes,
  system-of-record-invariant, write-attribution-schema-pack,
  write-attribution-cycle, serial-files, put-page-write-through-failure,
  write-attribution-import, write-attribution-timeline,
  write-attribution-sync.
  Lesson: any new writer file must be added to these path pins before review.
- /ship targeted lane (11 files): 118 pass, 0 fail.
- CI: `test.yml` runs only for master, and workflow dispatch is not allowed on
  this lane, so no CI run exists at `23610edb6a`. `gstack-ship-release accept`
  stopped with "no test.yml run"; the receipt records the full lane as skip
  with the local counts.

## 7. Review history (5 passes)

- Passes 1-4: full rounds on earlier heads (2-round cap reached earlier;
  passes 3 and 4 were granted extra rounds).
- Pass 5: one read-only full review of `23610edb6a`, granted as a third round
  past the 2-round cap, because a 4-line refactor after pass 4 changed
  `src/core/enrichment-stub-write.ts`. No code was written after it.
  - Four readers (specialist, adversarial, red-team, targeted): no findings.
  - The outside reviewer (codex-cli, gpt-6.2-sol, another model family) marked
    5 items blocking. Rulings: #2 and #4 repeat notes B and B-new; #1 (A) and
    #3 (B) are must-fix before master; #5 (C) is a named note.
- Pass 2's first outside-voice run was refused by the provider's content
  filter; a verbatim rerun completed.
- Totals in the receipt: passes=5, blocking_found=35, fixed=21, noted=17.

## 8. Gate commands

Environment (recreate on a new machine):

```bash
export PATH=$HOME/.gstack/runtimes/bun/1.4.4:$HOME/.cargo/bin:$HOME/.local/share/gstack/bin:$PATH
# load the gstack install-verdict env file with set -a (path differs per machine)
export CARGO_TARGET_DIR=/var/tmp/<lane>-target CARGO_INCREMENTAL=0   # never under /code
export TMPDIR=/var/tmp/<lane>/tmp
# Rust addon: build once, copy to /var/tmp/<lane>/addon.node
export GBRAIN_TEST_RUST_ENGINE_ADDON=/var/tmp/<lane>/addon.node GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1
```

One test file:

```bash
env -u MCP_AUTH_SECRET_KEY -u MCP_HTTP_PORT -u DATABASE_URL bun test --timeout=120000 ./test/<file> > log 2>&1
```

Full gate (run detached with `setsid nohup ... &` and a done-marker file;
tool jobs die at 2 h):

```bash
env -u MCP_AUTH_SECRET_KEY -u MCP_HTTP_PORT -u DATABASE_URL GBRAIN_TEST_SHARD_TIMEOUT=14400 bun run test > full-unit.log 2>&1
env -u MCP_AUTH_SECRET_KEY -u MCP_HTTP_PORT -u DATABASE_URL GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_TEST_RUST_ADDON_REQUIRED=1 \
  bun test --timeout=120000 test/rust-access-selfcheck-mode.serial.test.ts
for s in 1 2; do
  env -u MCP_AUTH_SECRET_KEY -u MCP_HTTP_PORT -u DATABASE_URL GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_TEST_KEEP_AMBIENT_ENV=1 \
    GBRAIN_RUST_MULTIUSER=1 GBRAIN_RUST_ACCESS_SELF_CHECK=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1 \
    SELFCHECK_LOG=selfcheck-shard$s.combined.log bash scripts/ci-rust-multiuser-selfcheck.sh $s 2
done
```

Serial reruns: each `test/<name>.serial.test.ts` alone with the addon env, at
head and at a base worktree, `timeout 1200`.

Targeted /ship lane: run each of these alone with the Rust env and sum the
counts: test/extract-entities-member-stubs, engine-parity/plain-member-writes,
rust-host-member-entity-stubs.serial, engine-parity/member-writes-hidden-entities,
access-hidden-page-writes, enrichment-service, extract-entities-managed,
access-ungranted-member-writes, canonical-writer-inventory,
scripts/serial-files, import-expected-revision-demotion.

Path-pin sweep: the 25 tests named in section 6, each alone.

A red in the gate is BLOCKED with a cause and a size, never a note, except
the trunk-owned reds listed in section 6.

## 9. Principal session wrap for resource reads (shipped)

Shipped in `e373bd9b59`, in `rust-engine/multiuser` through `0b73f46452`.

- `resources/list` and `resources/read` run in the member's own principal
  session.
- The resource gate checks only that the key is live, bound and allowed on
  the session; each resource read keeps its own scope check.
- Commits: `4042f4c2fa`, `45b6f593f4`, `4426ea7cad`, merge `d5084a19c9`
  (trunk `6fef8d2567`: shared skill resource reads apply room, guest and
  on-behalf-of declarations like tool calls).
- Related trunk finding id: aa30c23c.

## 10. Other open items

- READY for this lane was due 6 PM PST Tue Dec 8; it was sent Sun Dec 6.
- Plan audit left T2, T3, T4, T6, T7 and T9 PARTIAL; I9 (the dated
  follow-up list) is owed: sections 4 and 5 of this file are that list.
- Docs debt: the refusal codes `source_changed`, `readable_by_invalid`,
  `content_rejected` and `revision_conflict` have no how-to page for
  extract_entities; the tool catalog has only a one-line row.
- Changelog correction: an earlier report said item 4 was in the changelog in
  the coordinator's exact words. That was false. Item 4 is not in the
  changelog fragment.
- One early ruling was recorded with a placeholder thread code ending in `-1`
  because the gstack-approvals owner-ref format needs one. The words and time
  are the coordinator's.
- Privacy: the owner reads lane work the same day; keep real names out of
  public files.

## 11. Standing rules (short form)

- Keep going; ask only for access, credentials or a product decision.
- Every code change starts with gstack /autoplan and an approved plan; bug
  fixes carry a fail-first test.
- Ship every push with the real gstack /ship and keep its SHIP_RECEIPT line.
- Someone other than the author merges, at the exact checked commit.
- Plain English in titles, commits and notes; no internal shorthand or
  private names in commits, PR text, docs or changelog.
- Tell the truth, losses included. Never print an environment or a secret.
- Report only ready, blocked, a decision, or done; one lettered line per ask
  with a recommendation.
- Git: never merge to trunk, master or multiuser yourself; never force-push,
  rebase or stash; merge, never rebase; push only to your own lane branch.
- Cargo builds use `CARGO_TARGET_DIR` outside `/code`; prune `rust/target`.
- Clean up every machine and worktree you start.
