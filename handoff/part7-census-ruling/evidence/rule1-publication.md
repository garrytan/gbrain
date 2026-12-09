# RULE1 publication SQL alignment — J42, O43, K44

## TL;DR

Approved ruling `EMBER-part7-census-ruling` is implemented as three narrow, independent exact-master SQL pins. The stale shared-fixture cases were removed without changing the prerequisite `BASE_SQL` helper or any production query. The new pins preserve the master contracts for candidate-bounded relink carry (J42), cron exclusion defaults (K44), and audited purge planner statements (O43).

**Master comparison target:** `d4ea2d097a`.

| Case | Intended cut | Change | Result |
| --- | --- | --- | --- |
| J42 | 7.2 | Remove the obsolete no-query fixture and pin actual nonempty candidate facts through all/none/windows scope variants. | Exact master query/binds pass. |
| O43 | 7.3 | Replace the wrong-boundary opaque aggregate assertion with two audited master statements. | Exact master SQL, bind duplication, and whitespace pass. |
| K44 | 7.5 | Remove the stale prerequisite-helper fixture and pin the exact cron template with its default option tail. | Exact master SQL and `[false, []]` option binds pass. |

## Scope and decisions

### J42 — candidate-bounded relink carry

The retired fixture called `listClearedRelinkedFacts(source, slug)` without query candidates. That SQL is not an original-master caller contract: `inheritRelinkedEntities` returns when there are no candidates and otherwise calls the member with a nonempty `facts` array. The replacement independently pins exact SQL and binds for:

- `all` scope;
- `none` scope;
- window replacement/live scope;
- an empty `live` list; and
- no changed windows (`replace: []`, `live: null`).

Every actual query binds `ANY($3::text[])`. The prerequisite `BASE_SQL.listClearedRelinkedFacts` remains unchanged.

The obsolete fixture was first run before removal:

```text
bun test --timeout 60000 test/facts-conversation-sites-sql-pin.test.ts
39 pass / 2 fail
```

The two failures were exactly `countConversationPagesToExtract` and `listClearedRelinkedFacts`; this confirms those old fixture contracts had diverged from the approved behavior. Log: `/var/tmp/part7-publication-evidence/j-obsolete-fixture-red.log`.

### K44 — exact cron template and defaults

The production template already equals master after the fixed source-prefix substitution. The failing existing fixture had a prerequisite-owned expected SQL string and omitted the explicit option tail. The replacement pins the full master SQL literal and all seven binds, including `false, []` for default cron exclusion and allowlist options. The prerequisite `BASE_SQL.countConversationPagesToExtract` remains unchanged.

### O43 — audited purge statements, not an aggregate capture

The obsolete aggregate digest captured a six-bind typed chunk read at the wrong boundary. Current/master planning keeps the five-bind raw chunk caller, so reintroducing the typed read to reproduce the old digest would be a regression. The replacement pins only audited source-equal master statements:

- `planFactPurgeIds` retains separate `$4` and `$5` subject binds; and
- `planFactPurgeTakes` retains its six-space `WHERE` indentation and distinct four-bind protocol.

No v2/C prerequisite semantics, raw chunk caller, aggregate digest, or golden baseline changed.

## Regression discrimination

The production sources were already master-correct, so their tests were proved by temporary single-purpose source mutations, then restored from local copies. No temporary changes remain.

| Case | Temporary mutation | Red outcome | Log |
| --- | --- | --- | --- |
| J42 | Remove the `f.fact = ANY($3::text[])` candidate filter. | `0 pass / 1 fail` | `/var/tmp/part7-publication-evidence/final-j-revert-red.log` |
| K44 | Reverse the default cron-exclusion bind expression. | `0 pass / 1 fail` | `/var/tmp/part7-publication-evidence/final-k-revert-red.log` |
| O43 | Collapse the distinct purge-id subject bind and change purge-takes `WHERE` indentation. | `0 pass / 1 fail` | `/var/tmp/part7-publication-evidence/final-o-revert-red.log` |

The source files were restored before final validation; `git diff --check` passes.

## Final focused validation

```text
bun test --timeout 60000 test/facts-publication-ruling-j-sql-pin.test.ts
1 pass / 0 fail (5 expectations)

bun test --timeout 60000 test/facts-publication-ruling-k-sql-pin.test.ts
1 pass / 0 fail (1 expectation)

bun test --timeout 60000 test/facts-publication-ruling-o-sql-pin.test.ts
1 pass / 0 fail (1 expectation)

bun test --timeout 60000 test/facts-conversation-sites-sql-pin.test.ts
39 pass / 0 fail (81 expectations)

git diff --check
pass
```

Logs:

- `/var/tmp/part7-publication-evidence/final-j-green.log`
- `/var/tmp/part7-publication-evidence/final-k-green.log`
- `/var/tmp/part7-publication-evidence/final-o-green.log`
- `/var/tmp/part7-publication-evidence/final-existing-green.log`

## Commit mapping for cut integration

Each commit is intentionally path-narrow and can be applied independently to its owning cut without merging the 7.5 worktree into lower cuts:

| Cut | Commit | Contents |
| --- | --- | --- |
| 7.2 | `43066698c3` | J42 obsolete no-query fixture removal and candidate-bounded relink pin. |
| 7.3 | `5d9f0b3bcb` | O43 audited purge-statement pin. |
| 7.5 | `66fe7f0b6e` | K44 stale fixture removal and cron-default pin. |

## Known validation limitation

`bunx tsc --noEmit --pretty false` was attempted before finalization and aborted after approximately 29 seconds with V8 heap exhaustion at the 4 GB limit (`FATAL ERROR: Ineffective mark-compacts near heap limit`). This is an environment limitation recorded as infrastructure issue `8755`, not a type-error result. No full gate, release gate, PR, CI run, bot contact, or push was performed, as directed.
