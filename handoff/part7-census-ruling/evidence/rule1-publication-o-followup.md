# O43 follow-up — executed purge-plan restoration and audited baseline

## TL;DR

We learned the previous O43 check was disconnected from the failing owner pin. You should apply this follow-up only to cut 7.3: it restores the actual `planFactPurge` members to their exact master SQL/bind/whitespace protocol and replaces the still-red 101-statement aggregate digest with per-statement assertions run through the real plan.

**Master target:** `d4ea2d097a`.
**Affected own pin:** `test/purge-plan-sql-pin.test.ts`, introduced in `4ed12f9f`.

## Executed-path trace

`planFactPurge()` calls, in order:

1. `purgeSubjectPageLive()`;
2. `planFactPurgeIds()` in `src/core/engine-sql/facts-purge.ts`;
3. `planFactPurgeTakes()` in `src/core/engine-sql/takes-reads.ts`;
4. `discoverWithdrawalTargets()`, whose currently executed chunk scan is the raw five-bind statement;
5. remaining planner, dry-run and request reads.

The previous O-only test imported the two planner functions directly. That did not exercise the failing aggregate. This follow-up changes the original `test/purge-plan-sql-pin.test.ts` aggregate assertion itself and drives `planFactPurge()` plus the same dry-run/request calls that produce all 101 captured statements.

## Source restoration

The actual typed planner differed from master before this change:

- `planFactPurgeIds` rendered `$4::text` / `$5::text`, duplicated the subject bind, and placed `AND NOT` on a separate line.
- `planFactPurgeTakes` had two extra spaces before `WHERE` and four before its `OR` line.

Restored exact master protocol:

- `planFactPurgeIds`: `$4='*' OR entity_slug=$4`, one subject bind, original inline `AND NOT`, original layout.
- `planFactPurgeTakes`: master six-space `WHERE` line and six-space `OR` line.

No prerequisite v2/C behavior was changed. The raw withdrawal chunk caller remains raw and master-shaped.

## Why the aggregate digest is removed, not refreshed

The old expected digest is `cfd632242d68cb5af88173307fdf3d06ff5ff6f8c50e141f3ca62682012d95cc`. It was captured with a six-bind typed chunk query. The real executed plan uses master’s five-bind raw chunk query:

```text
params: ["src-a", "[]", 0, 128, []]
```

The original digest fails on the actual cut before restoration (`04090ae4…`) and still fails after the targeted master restoration (`58b08143…`): other held v2/C statements remain outside O43. Therefore a replacement whole-sequence digest would falsely authorize those unrelated protocol differences.

The revised original test instead audits the three relevant statements at their real positions in the 101-statement trace:

- `planFactPurgeIds` at index 1;
- `planFactPurgeTakes` at index 2;
- raw withdrawal chunks at index 8, including text, five binds, and lane.

It retains the `101` statement-count check but intentionally contains no aggregate digest.

## Evidence

### Real fail-first, prior to port

With the exact pre-port cut-3 implementations restored temporarily, the revised real-plan test fails at `planFactPurgeIds`:

```text
3 pass / 1 fail
Received: $4::text='*' OR entity_slug=$5::text
Received params: ["src-a", "world", "abcdef0123456789", "*", "*"]
```

Log: `/var/tmp/part7-publication-evidence/o-executed-current-red.log`.

### Green after port

```text
bun --no-env-file test --timeout 60000 test/purge-plan-sql-pin.test.ts
4 pass / 0 fail (24 expectations)
```

Log: `/var/tmp/part7-publication-evidence/o-final-audited-green.log`.

### Separate executed-member revert proofs

Each restored source was reverted alone, so the first `planFactPurgeIds` assertion cannot mask the later takes assertion.

| Reverted source only | Result | Observed failure | Red log | Restore-green log |
| --- | --- | --- | --- | --- |
| `src/core/engine-sql/facts-purge.ts` | `3 pass / 1 fail` | `planFactPurgeIds` reverts to `$4::text` / `$5::text` and binds the subject twice. | `/var/tmp/part7-publication-evidence/o-facts-purge-only-revert-red.log` | `/var/tmp/part7-publication-evidence/o-facts-purge-only-restored-green.log` |
| `src/core/engine-sql/takes-reads.ts` | `3 pass / 1 fail` | `planFactPurgeTakes` reverts to the non-master `WHERE`/`OR` indentation. | `/var/tmp/part7-publication-evidence/o-takes-reads-only-revert-red.log` | `/var/tmp/part7-publication-evidence/o-takes-reads-only-restored-green.log` |

Both restores independently return the complete focused test to `4 pass / 0 fail`.

### Stale aggregate remains red after the source port

The original own aggregate pin was temporarily restored after the exact master source restoration. It remained red rather than being forced green:

```text
Expected: cfd632242d68cb5af88173307fdf3d06ff5ff6f8c50e141f3ca62682012d95cc
Received: 58b08143cad6cb2d42db6b80708cdddc17f3511b60c4281be833f4a6fab3cb51
3 pass / 1 fail
```

Log: `/var/tmp/part7-publication-evidence/o-original-aggregate-after-port-red.log`.

## Scope

This is an O-only follow-up for 7.3. It does not alter J42/K44, `BASE_SQL`, golden fixtures, raw chunk routing, held v2/C semantics, Rust planner behavior, release/full gates, PRs, CI, or remote state.

## Commit mapping

- Superseded disconnected O helper-test commit: `5d9f0b3bcb`.
- Reverted from the publication branch: `c62bb0269f`.
- Original isolated 7.3 correction commit: `94256d4c7f`.
- Actual commit applied by main to cut 7.3: `7a89230e7b`.

The red logs above were captured from the isolated source-equivalent `94256d4c7f` tree. The final applied source is main's `7a89230e7b`; the mapping is corrected here to avoid implying that the transient pre-amend `e0533f31c6` is the landed source.
