# Withdrawal, connector and purge SQL-pin causal classifications

TL;DR: All seven cases are CUT-ONLY. None is inherited or sandbox-only; none qualifies for automatic pin refresh. Four withdrawal failures come from pre-part7 prerequisite v2/C changes, two connector failures come from canonical master adding published-works, and the purge digest copied a capture from the wrong chunk-rendering boundary. All seven have actionable DECISION options below.

## Immutable controls

Master: `72d115ef232ad86ee825659ed41d651aaa8a0645`.
- Cut1: `b545282377dbd48bb3f55aa33d365bc1ea3e485e`
- Cut2: `438c24fd680732dc4444c136e5b139c029f5c681`
- Cut3: `ae7abbd358eadbf028c2b5b3ca1e02b60a8f23c3`
- Cut4: `cd9b737d2b4168ede109d792b90f7771994f7c05`
- Cut5: `7341fb9c41123f391295732014e8da5c3593c4ee`

| Suite | Exact master | Cut1 | Cut2 | Cut3 | Cut4 | Cut5 |
|---|---|---|---|---|---|---|
| `test/withdrawal-discovery-reads-sql-pin.test.ts` |4 pass/0 fail|0/4|0/4|0/4|0/4|0/4|
| `test/engine-sql-dynamic-pins-b.test.ts` |ABSENT|31/2|31/2|31/2|31/2|31/2|
| `test/purge-plan-sql-pin.test.ts` |ABSENT|ABSENT|ABSENT|3/1|ABSENT|ABSENT|

ABSENT is not an inherited failing control. Counts come from exact-ref existing census logs, not a transplanted suite. Read-only source inspection only here; no repository code was run.

## Seven case lines

- **CUT-ONLY**, first cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e` — `claim_keys sends the old keying statement`. Exact master PASS; precise cause `e3ece1a2b6786ab0180f454774b648b094ee613e`; DECISION A; no automatic refresh.
- **CUT-ONLY**, first cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e` — `claim_matches sends the old fingerprint match statement`. Exact master PASS; precise cause `e3ece1a2b6786ab0180f454774b648b094ee613e`; DECISION A; no automatic refresh.
- **CUT-ONLY**, first cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e` — `split_fence_slots sends the old split fence statement`. Exact master PASS; precise cause `e3ece1a2b6786ab0180f454774b648b094ee613e`; DECISION B; no automatic refresh.
- **CUT-ONLY**, first cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e` — `target_pages and sample_slugs send the old page reads`. Exact master PASS; precise cause `e3ece1a2b6786ab0180f454774b648b094ee613e`; DECISION B; no automatic refresh.
- **CUT-ONLY**, first cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e` — `repair-bookkeeping.ts rendered SQL > listConnectorSources matches the connector kinds with one bound array`. Exact master ABSENT; precise cause `a23587ceb2515559a2753951519dcda529d56478`; DECISION C; no automatic refresh.
- **CUT-ONLY**, first cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e` — `repair-bookkeeping.ts rendered SQL > listConnectorSources with a lock takes the lock statement first and binds the kinds in both`. Exact master ABSENT; precise cause `a23587ceb2515559a2753951519dcda529d56478`; DECISION C; no automatic refresh.
- **CUT-ONLY**, first cut3 `ae7abbd358eadbf028c2b5b3ca1e02b60a8f23c3` — `the plan, dry run and request finders send the same 101 statements as before (99 plus the learning_items probe), in order, on the same lanes`. Exact master ABSENT; precise cause `4ed12f9f39e116b2d74f5f5b4e345f83c592d5b3`; DECISION D; no automatic refresh.

## Withdrawal4: exact prerequisite deltas

Precise causal SQL commit: `e3ece1a2b6786ab0180f454774b648b094ee613e` (stand-in base6.7), not part7.1. Existing pin origin: `a9c0908f74bc0290ca7cd7f01944bce6f4dd512a`. The caller is blob-identical on master/cuts (`f346da09...`), as is the pin (`32aca2c5...`). The original master caller already delegates to `readWithdrawalDiscovery`; original master SQL is therefore the member at the exact master ref, not a later raw-call invention.

### `claim_keys sends the old keying statement`

Adds gbrain_fact_fingerprint_v2 fallback between current and v1 fact lookup inside COALESCE. Binds and lane do not change.

NOT BYTE-IDENTICAL; potentially different normalized key for retained v2 hashes. Original master member lines53-58 has no v2 fallback.

```sql
62: const CLAIM_KEYS_SQL = `WITH w AS (
63:       SELECT w.visibility,w.fact_hash,COALESCE(w.subject,'*') AS subject,gbrain_fact_normalize(COALESCE(w.claim,
64:         (SELECT f.fact FROM facts f WHERE f.source_id=$1 AND f.visibility=w.visibility AND gbrain_fact_fingerprint(f.fact)=w.fact_hash LIMIT 1),
65:         (SELECT f.fact FROM facts f WHERE f.source_id=$1 AND f.visibility=w.visibility AND gbrain_fact_fingerprint_v2(f.fact)=w.fact_hash LIMIT 1),
66:         (SELECT f.fact FROM facts f WHERE f.source_id=$1 AND f.visibility=w.visibility AND gbrain_fact_fingerprint_v1(f.fact)=w.fact_hash LIMIT 1))) AS norm
67:       FROM jsonb_to_recordset($2::text::jsonb) w(visibility text,fact_hash text,subject text,claim text)
68:     ) SELECT * FROM w`;
```

Pin/cut source: https://github.com/garrytan/gbrain/blob/b545282377dbd48bb3f55aa33d365bc1ea3e485e/test/withdrawal-discovery-reads-sql-pin.test.ts#L32
Typed source: https://github.com/garrytan/gbrain/blob/b545282377dbd48bb3f55aa33d365bc1ea3e485e/src/core/engine-sql/withdrawal-discovery.ts#L62

### `claim_matches sends the old fingerprint match statement`

Adds gbrain_fact_fingerprint_v2(i.claim) to the fingerprint IN list. Binds and lane do not change.

NOT BYTE-IDENTICAL; expands accepted hash compatibility. Original master member lines60-64 only has current and v1.

```sql
77: const CLAIM_MATCHES_SQL = `SELECT DISTINCT i.id,i.ambiguous
78:       FROM jsonb_to_recordset($1::text::jsonb) i(id integer,slug text,claim text,visibility text,ambiguous boolean)
79:       JOIN jsonb_to_recordset($2::text::jsonb) w(visibility text,fact_hash text,subject text)
80:         ON (i.visibility IS NULL OR i.visibility=w.visibility) AND (w.subject='*' OR w.subject=i.slug)
81:           AND w.fact_hash IN (gbrain_fact_fingerprint(i.claim),gbrain_fact_fingerprint_v2(i.claim),gbrain_fact_fingerprint_v1(i.claim))`;
```

Pin/cut source: https://github.com/garrytan/gbrain/blob/b545282377dbd48bb3f55aa33d365bc1ea3e485e/test/withdrawal-discovery-reads-sql-pin.test.ts#L47
Typed source: https://github.com/garrytan/gbrain/blob/b545282377dbd48bb3f55aa33d365bc1ea3e485e/src/core/engine-sql/withdrawal-discovery.ts#L77

### `split_fence_slots sends the old split fence statement`

Adds COLLATE "C" in both the m.region cursor tuple and ORDER BY. Parameters are unchanged.

NOT BYTE-IDENTICAL; cursor and ordering can differ under non-C database collation. Original master member lines46-51 has no explicit collation.

```sql
55: const SPLIT_FENCE_SLOTS_SQL = `SELECT m.page_id,p.slug,m.region,
56:         (s->>'open_start')::bigint::text AS open_start,sum((s->>'end')::bigint-(s->>'start')::bigint)::text AS bytes
57:       FROM page_body_manifest m JOIN pages p ON p.id=m.page_id CROSS JOIN LATERAL jsonb_array_elements(m.facts_slots) s
58:       WHERE p.source_id=$1 AND p.body_storage='segmented' AND m.gen_to IS NULL AND m.staging_id IS NULL AND m.facts_slots<>'[]'::jsonb AND s ? 'open_start'
59:         AND ($2::text[] IS NULL OR p.slug=ANY($2::text[])) AND (m.page_id,m.region COLLATE "C",(s->>'open_start')::bigint)>($3::int,$4::text,$5::bigint)
60:       GROUP BY m.page_id,p.slug,m.region,(s->>'open_start')::bigint ORDER BY m.page_id,m.region COLLATE "C",(s->>'open_start')::bigint LIMIT $6`;
```

Pin/cut source: https://github.com/garrytan/gbrain/blob/b545282377dbd48bb3f55aa33d365bc1ea3e485e/test/withdrawal-discovery-reads-sql-pin.test.ts#L61
Typed source: https://github.com/garrytan/gbrain/blob/b545282377dbd48bb3f55aa33d365bc1ea3e485e/src/core/engine-sql/withdrawal-discovery.ts#L55

### `target_pages and sample_slugs send the old page reads`

target_pages still matches and its assertion passes; sample_slugs alone adds ORDER BY slug COLLATE "C" LIMIT 20.

NOT BYTE-IDENTICAL for sample_slugs; sorted first20 can change under a linguistic locale. Original master member line44 uses ORDER BY slug LIMIT 20.

```sql
53: const SAMPLE_SLUGS_SQL = `SELECT slug FROM pages WHERE source_id=$1 AND id=ANY($2::int[]) ORDER BY slug COLLATE "C" LIMIT 20`;
```

Pin/cut source: https://github.com/garrytan/gbrain/blob/b545282377dbd48bb3f55aa33d365bc1ea3e485e/test/withdrawal-discovery-reads-sql-pin.test.ts#L75
Typed source: https://github.com/garrytan/gbrain/blob/b545282377dbd48bb3f55aa33d365bc1ea3e485e/src/core/engine-sql/withdrawal-discovery.ts#L53

Original master SQL: https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/engine-sql/withdrawal-discovery.ts#L44

## Connector2: published-works, not a lock-order change

Precise value cause: master commit `a23587ceb2515559a2753951519dcda529d56478` adds `published-works` to canonical `CONNECTOR_SOURCE_KINDS`. Pin introduced earlier in prerequisite `e3ece1a2b6786ab0180f454774b648b094ee613e` hard-codes six kinds at test line143. SQL text is unchanged; unlocked fails once in params and locked twice, once per lock/read.

Original master caller is `src/core/persistence/connector-checkpoint-migration.ts`, not the different item-holds query. Its loadable read and lock inline `CONNECTOR_KINDS_SQL`, already containing all seven values. Typed member binds a copied canonical array through `= ANY($1::text[])`. The intended membership matches; the SQL text/parameter protocol does not match byte for byte. Both cases remain DECISION because the pin is prerequisite-owned and original-master bytes differ.

https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/persistence/connector-checkpoint-migration.ts#L43
https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/persistence/connector-checkpoint-migration.ts#L109
https://github.com/garrytan/gbrain/blob/b545282377dbd48bb3f55aa33d365bc1ea3e485e/src/core/engine-sql/repair-bookkeeping.ts#L97
https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/persistence/connector-kinds.ts#L9

## Purge1: exact 101-statement digest cause

First cut3; own-part7 pin introduced by `4ed12f9f39e116b2d74f5f5b4e345f83c592d5b3`. At introduction and at exact cut3 the reconstructed output is the same101 statements, hash `04090ae4d65abec9e6103fb5bfeccbc15ffb0814722bc9f1fdd93745d1b37e38`, exactly the census received hash. The expected pin is `cfd632242d68cb5af88173307fdf3d06ff5ff6f8c50e141f3ca62682012d95cc`.

The test blob was copied unchanged from `ddf550db0450081291da8449116d9c1554508e8d` (`2f3899f0929b17629b6f9545d0b6aef59d05cc2d`). That capture commit also changed the withdrawal chunk caller from raw SQL to `listWithdrawalChunks`; this cut did not carry that caller migration. The current withdrawal caller is exactly original master blob `f346da09...`.

**Exact isolation:** replace only zero-based statement8 (ninth SQL statement) among101 with the capture-era typed chunk rendering below. All100 other statements, their binds, ordering and lanes stay untouched. SHA256 becomes exactly the expected `cfd63224...`. Thus the stale capture boundary fully explains the aggregate failure; it is not a vague hash drift.

Current/master statement8:
```sql
SELECT c.id,c.page_id,p.slug,c.chunk_text
      FROM content_chunks c JOIN pages p ON p.id=c.page_id
      WHERE p.source_id=$1 AND c.id>$3 AND ($5::text[] IS NULL OR p.slug=ANY($5::text[]))
        AND EXISTS (SELECT 1 FROM jsonb_to_recordset($2::text::jsonb) k(subject text,patterns text[])
          WHERE (k.subject='*' OR k.subject=p.slug) AND lower(c.chunk_text) LIKE ALL(k.patterns))
      ORDER BY c.id LIMIT $4
```
Params: `["src-a", "[]", 0, 128, []]`; lane `pool`.

Capture-era typed statement8:
```sql
SELECT c.id,c.page_id,p.slug,c.chunk_text FROM content_chunks c JOIN pages p ON p.id=c.page_id
        WHERE p.source_id=$1 AND c.id>$2 AND ($3::text[] IS NULL OR p.slug=ANY($4::text[]))
          AND EXISTS (SELECT 1 FROM jsonb_to_recordset($5::text::jsonb) k(subject text,patterns text[])
            WHERE (k.subject='*' OR k.subject=p.slug) AND lower(c.chunk_text) LIKE ALL(k.patterns))
        ORDER BY c.id LIMIT $6
```
Params: `["src-a", 0, [], [], "[]", 128]`; lane `pool`.

The typed renderer binds source, after, subjects twice, key JSON, limit in appearance order (six binds), and moves FROM/indentation. The original raw read keeps keys at$2, after$3, limit$4, subjects$5 reused (five binds). Neither loses or gains a statement.

**Why this still is not an authorized refresh:** the own-part7 pin ownership condition passes, but full-sequence original-master byte equality fails. `planFactPurgeIds` activation in 73c7d9012815ac9e38317418d658917f2fde89ca uses the member introduced by d029699d29b762b64fe0ce1ad4f8a083fc8855e3: index1 repeats subject as$4/$5 with explicit text casts and extra newline versus original master reusing$4; index2 `planFactPurgeTakes` has different indentation. Prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e additionally changes v2 at index3 and C at index7. These are separate from the isolated old-pin/current mismatch; the old pin already incorporates them. The fake proves SQL sequences, not live-engine behavior.

https://github.com/garrytan/gbrain/blob/ae7abbd358eadbf028c2b5b3ca1e02b60a8f23c3/test/purge-plan-sql-pin.test.ts#L138
https://github.com/garrytan/gbrain/blob/ddf550db0450081291da8449116d9c1554508e8d/src/core/engine-sql/chunk-reads.ts#L334
https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/facts/withdrawal-discovery.ts#L153
https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/facts/purge.ts#L173
https://github.com/garrytan/gbrain/blob/ae7abbd358eadbf028c2b5b3ca1e02b60a8f23c3/src/core/engine-sql/facts-purge.ts#L63

## Actionable decisions (no edits authorized by this report)

### DECISION A

The pre-part7 prerequisite adds v2 fingerprint compatibility, while the existing master pin and original master typed member only try current/v1. This changes matching behavior, not only formatting.

Keep the prerequisite v2 compatibility behavior or preserve exact master behavior?
- A1: Explicitly approve prerequisite v2 compatibility, prove old/current/v2 hash matching and precedence behavior, and authorize the existing-pin changes.
- A2: Restore the original master two-fingerprint SQL byte for byte; no existing pin changes.
- Recommendation: 1 if compatibility with retained v2 hashes is intended; this requires explicit behavior/pin authorization and is not a safe-refresh instruction.

### DECISION B

The prerequisite replaces database collation with C ordering in a split-fence cursor and slug sample. Original master caller SQL does not do this.

Keep deterministic byte ordering or preserve master collation?
- B1: Explicitly approve C ordering for both cursor comparison and ORDER BY, prove cross-engine/non-ASCII boundary behavior, and authorize prerequisite-owned pin changes.
- B2: Restore exact master locale-dependent SQL and preserve its pins.
- Recommendation: 1 for a deterministic cross-engine cursor/sample contract, only with explicit behavior approval; linguistic-locale results can differ.

### DECISION C

Canonical master includes published-works but the prerequisite pin hard-codes six kinds. The typed ANY-array protocol also differs from original master inline IN SQL.

Authorize the prerequisite pin update while retaining ANY, or restore the original master IN protocol?
- C1: Explicitly authorize both prerequisite pin cases to append published-works, retaining canonical seven-kind membership and the typed ANY array protocol.
- C2: Restore original master inline IN rendering, including all seven canonical kinds, in typed members and pin the exact statements.
- Recommendation: 1: preserve the valid published-works connector and current canonical-list binding. Do not remove a real connector merely to satisfy the old six-kind pin.

### DECISION D

The aggregate pin was copied from a capture with a typed six-bind chunk read, while this cut retains the original master raw five-bind chunk read. Both digest variants are reproduced exactly. The complete typed plan still differs from original master SQL at other statements, so strict refresh authorization is not met.

Restore the byte-preserving contract before rebaselining, or explicitly approve the current protocol/behavior deltas?
- D1: Restore original master planFactPurgeIds SQL/binds and planFactPurgeTakes whitespace, decide prerequisite v2/C behavior separately, and replace the opaque wrong-boundary capture with an audited per-statement baseline before refreshing the own-part7 aggregate hash.
- D2: Explicitly approve the current planner placeholder/cast/whitespace deltas plus prerequisite v2/C changes, retain the master raw chunk read, and authorize the own-part7 digest refresh to 04090ae4d65abec9e6103fb5bfeccbc15ffb0814722bc9f1fdd93745d1b37e38 after required parity proof.
- Recommendation: 1 under the stated byte-preservation contract. Do not migrate the raw chunk caller to the six-bind member solely to recreate an obsolete hash, and do not blindly regenerate the digest.

## All evaluated hypotheses

- **DISCARDED — Inherited exact-master failures:** Withdrawal suite passes4/4 on exact master; dynamicB and purge suites are ABSENT, not failing master controls.
- **DISCARDED — Sandbox/runtime flake:** Census shows stable text/parameter deltas on every ref where present. Static source-only reconstruction reproduces both purge digests exactly without Bun, repository imports, DB or runtime timing.
- **DISCARDED — Part7.1 SQL changes cause the withdrawal4:** Full e3ece1 prerequisite diff already introduces all4 v2/C deltas; master/cut caller and pin blobs are equal. Do not assign to83e018 merely because cut1 exposes them.
- **DISCARDED — Withdrawal pin merely missed enhanced original-master SQL:** Exact master typed member is the old expected SQL, without v2 or C. The original caller already invokes that member; no enhanced master caller text justifies refresh.
- **ACCEPTED — Prerequisite v2/C SQL changes cause withdrawal4:** Full exact diff and expected/received logs isolate each named change; params unchanged.
- **DISCARDED — DynamicB failure caused by changed lock order or SQL:** Both logs have identical expected/received text. Only one added kind in each read/lock parameter array differs.
- **ACCEPTED — Published-works canonical-list growth causes dynamicB2:** a23587ce grows the shared canonical list from6 to7; the prerequisite test still hard-codes6. Master raw caller already derives all7 through CONNECTOR_KINDS_SQL.
- **DISCARDED — DynamicB is strict authorized own-part7 refresh:** Pin originates e3ece1 prerequisite and ANY array rendering is not original master inline IN bytes, despite equivalent intended membership.
- **DISCARDED — Purge digest introduced by later merged safety changes:** Same current04090ae4 sequence reconstructs at pin introduction4ed12f9 and exact cut3; later changes do not explain this mismatch.
- **DISCARDED — Purge learning_items count/order drift:** 101 count passes. Reconstruction includes37 probes including learning_items, each with tx timeout/count, and matches current digest. Replacing only chunk statement preserves count/order/lanes and matches expected.
- **DISCARDED — Purge probeItems SELECT item versus SELECT * causes digest:** Fake counts0 in aggregate path, so no item read runs. The separate probe-items pin passes.
- **DISCARDED — Purge JSON reason escaping causes production mismatch:** Original master caller and typed helper both use JSON-escaped claim/reason. Correctly escaping reason in reconstruction reproduces current digest; the earlier plain-reason reconstruction was investigator error, not a production bug.
- **DISCARDED — Purge planner raw-vs-typed/v2/C deltas explain expected digest alone:** All independent combinations of four known deltas were checked statically; none produced expected digest. They are real original-master parity differences, but not the isolated old-pin/current-sequence difference.
- **ACCEPTED — Purge expected digest captures a different chunk rendering boundary:** Only index8 replaced with exact ddf550 listWithdrawalChunks SQL+params6 converts current101 digest04090ae4 to expectedcfd63224. Test blob identical atddf550,4ed12f9,cut3; current/master withdrawal caller blobf346 is unchanged and still raw.
- **DISCARDED — Purge own-part7 pin can be blindly refreshed now:** Pin is own-part7 and exact stale boundary is proved, but full sequence does not match original master SQL. Strict authorization requires both ownership and byte matching; second condition fails.

## Evidence and limits

- Machine-readable report embeds seven case records, full relevant causal diffs, original-master excerpts, and all101 reconstructed statements.
- Static proof: `sqlpin-static-sequence.py` and `sqlpin-static-sequence.json` in this directory. Python uses standard-library parsing/hash plus immutable git-show text only, never repository execution.
- Census: `/code/.generated_artifacts/part7-sqlpin-census.{md,json}`; exact per-ref raw log paths are attached to each JSON case.
- No shared-tree changes, branch switches, tests/builds, pin edits, held-fence/part6/matcher11227 edits, production access or outside contacts. No live PostgreSQL/PGLite/Rust parity claimed.
- Final tally:7 CUT-ONLY;0 INHERITED;0 SANDBOX-ONLY;0 unclassified;0 authorized safe refresh;7 DECISION.
