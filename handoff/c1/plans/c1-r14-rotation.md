# C1 carry r14 rotation notes (2026-12-14 ~14:30 PST)

r14 replaced r13. Briefs: 14676 (r14, overrides r13), 14677 (r13), 14678 (EMBER-c1-116), plus EMBER-c1-123 (below). Gates, Rule409 commands, machine notes and standing rules are unchanged from c1-r13-rotation.md and c1-r12-rotation.md; read both.

## Heads at rotation (origin)
- vorflux/c1-carry = 2af1efc918 (0d11 ACCEPTED at 62fdc3f456, 0d9b ACCEPTED at 2af1efc918, EMBER-c1-123). Nothing new on carry since.
- vorflux/c1-carry-handoff = this commit (adds this file and patches/).
- vorflux/c1-lw1-red = 318dc7b39f. Read only: journal 2b12ee3fc5. Do not touch PR 11505.
- Local only (not pushed, no commits): vorflux/c1-carry-a, vorflux/c1-carry-v1 (both at 2af1efc918). Delete them with the dedicated branch tool.

## Rulings
- Latest EMBER-c1-123. A DECISION for V1 was sent as EMBER-c1-124 (unruled). Next ruling number after it: EMBER-c1-125.
- 123: order is V1, V2, V3, then A, B, 0c, 0e, D, 3 (minus held-reads.ts:82 and the projection site V2 takes), 3b, 3c(+b), 3d, 4c(a), 4b, 5, 6, INIT (on Ember's relay of part 8's final head), E.
  - V1 CLI remember, V2 MCP remember (stops at page-body/projection.ts:235, V2 owns it; classify read/write; a typed WRITE member <=~150 lines), V3 MCP search/recall/get (stops at readPageTrustRows, eligibility/stamp.ts:47/:81 from ops/search.ts:236; reproduce which lookup shape refuses, ids/keys/includeDeleted; closes owed 15be033add).
  - Each: repro on fresh `init --rust` with the exact error; red 4-arm parity case first (verb output byte-identical) in its own fast-forward commit; after the fix, rerun on Rust and name the next refusal in the DONE.
  - GO: TS-only, <=~150 source lines, no new member. New member or any rust/ change: DECISION with size.
  - Do not touch journal-owned files: pool-pairs.ts, facts-trust.ts 18/40/42, page-ops.ts:53, private-provenance.ts, held-reads.ts, effect-facts.ts. `access member add` / `search --as` (access/members.ts:124 getMember) are the multi-user lane: name only.
  - Journal pin inference and apple-contacts serves.ts:30 go to the journal lane. Named limits on the handoff branch: apple-contacts retireAllPersonFacts, the unproven imessage owned-folder path, no OAuth-client case, `sources add --url` at :616/:647.

## A case: HELD (patches/c1-a-case-hold.patch)
- Parity probe (numbers 1.0, 1e2, 12345678901234567890, 1e21, 0.5, [1e2,'x']; U+0130 and U+212A; listEntityKeyRows tokens): pglite = pg17 = postgres. Rust diverged on the big ints (match nothing), 1e21 ('1e+21' matched), and U+0130 (matched 'i̇stanbul-example' where SQL matches 'istanbul-example'). K (U+212A) equal on all arms.
- Fix (~20 lines, rust/crates/gbrain-store/src/identity_auto.rs): value_texts uses jsonb::number_text / jsonb::pg_jsonb_text; token_forms uses cli_reads::pg_text pg_lower(btrim(..)). Unit test numbers_and_capitals_read_as_postgres_spells_them passed. Test file assertions plus Rust tally pin compared 3.
- Resume: git apply on a new branch from carry, cargo fmt (import order, split the long assert_eq), `bun run rust:build`, report the new addon sha256, rerun all arms. Addon now 76f8fcc278c0...aae93.

## V1 CLI REMEMBER: DECISION sent (EMBER-c1-124), held (patches/c1-v1-admission-hold.patch, 8 files +80/-14)
- Repro on carry: `Error [unavailable]: This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.` rc=1. `put` refuses the same way.
- First stop is journal.ts:257 assertPageRequestIdentity, not withdrawalDates (withdrawal.ts:207 already uses listFactWithdrawalDates).
- The patch (Rust-only isRustEngineKind/lacksRawSql branches on served members) gets through admission: topology/identity, source FOR SHARE, remember source, isFactWithdrawn, journal limits, declareDurablePersistence, graduationTablePresent false, schema version, insertWriteRequest, inert consumer heartbeat. Result: rc=10 accepted, never settles.
- Next refusal: effects.ts:954 requireLegacyPart5Sql 'hasRearmableTargets' (consumer.ts:915 drainEffects), then effect-recovery-scan.ts:9 'listEffectRecoveries', segmented-mirror-gate.ts:89, consumer.ts:732/:769, refresh-barrier.ts:146/148/161, worktree-refresh.ts:1243, topology-recovery.ts:224, an unserved pool.options read. Claim/prepare/publish not traced.
- Not shipped because admission alone would journal a write Rust can never complete.
- Options sent: A park as a named limit (recommended), B open the consumer cut (size first), C Rust-only direct remember (putPage + insertFact; output lacks write_request fields, needs a parity ruling).
- Debug method: a temporary copy of rust-engine/errors.ts logging `C1_DBG refuse <member>` plus a stack in capabilityMissing, and a temporary hook in rust-engine.ts's refuse loop that logs each executeRaw SQL and resolves [] (C1_INV). Never commit either.

## Owed before the C1 PR (unchanged)
readPageTrustRows 15be033add (V3); combined-chain put 2 storage_error check; whoami x8; carry+journal trial run with verb tally; plugin bundle at final head; Bun 1.4.4 side-by-side.

## Last gate state (2af1efc918)
Census 2808/5 (known 5). Rule409 surface-absence 2/0, reachable-guards 2/0 on pg17 and pg16. Addon 76f8fcc278c0...aae93. Plugin 3 files, 667923 bytes.
