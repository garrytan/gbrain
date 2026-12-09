Rust source checks now retain stored upstream observations and report populated keyword maintenance counts.
The change adds populated checks for the 41 approved members. The final source cut and required reviews remain pending.

## Known losses

- `listCatalogForeignKeys` refuses with `engine_capability_missing`, capability `raw_sql`, before mutation. The native store has no SQL foreign-key inventory. Owner: part 6. Expiry: December 21, 2026, 11:59:59 PM PST (`2026-12-22T07:59:59Z`). Recheck the expiry before landing; never land with an expired pin.
- OAuth bound-source integrity differs on exact master `1fe246f7e6711dfc032d9e6881384483f5091f6a`. PGLite accepts and diagnoses a missing bound source; Postgres rejects it with `23503`. Rust matches master PGLite. No Postgres schema change.
- Native keyword maintenance uses the current native index, rather than SQL vector updates. It reports the maintained page or chunk count and invokes progress for positive counts. The populated one-page/one-chunk case passes; resumed checkpoint and concurrent mutation behavior are not certified by that case.

## Testing

- Sources: 8 pass, 0 fail, 143 assertions; Rust 8 equal, no stops.
- Keyword: 3 pass, 0 fail; Rust 3 equal, no stops.
- Catalog: 1 pass, 0 fail; one exact named no-write refusal, not result equality.
- Native source reader: 3 pass, 0 fail. Initial test expected milliseconds instead of the native microsecond ISO format; corrected the test oracle.
- Doctor SQL assertions: 9 pass, 0 fail, 31 assertions after preserving the master trust-origin filters in the stale expected SQL. No trust filter was removed.
- Full TypeScript and final preservation results belong in the final PR only after the final source cut.

## Approval

Ember approved the capability split in `EMBER-part6-6a-6b` and the four corrections in `EMBER-part6-6a-four-gaps`. These are Ember's rulings, not Garry's.

## Readiness

NOT READY. This is backup work, not a final PR source. Await the relayed reviewed Part 5 base, dependency-closed source cut, own-source cap check, final CI, required Gemini reviews and real `/ship` receipt. No PR may use the local merged Part 5 trial.

Doctor test correction accepted by Ember: test/doctor-facts-trust-sql.test.ts is absent from master. The production SQL is unchanged from master, including all four trust-origin protections. Only stale expected SQL changed.

## Usage row order
equal-cost usage rows now sort by model, then phase
Decision10874=A is conditional on no baseline tie-order contract. Baseline214fe SQL orders only by sum(cost_usd) DESC NULLS LAST. Existing operation tests locate populated models/phases by name, not index; empty arrays only use full equality. Spend-controls documents no tie ordering. PostgreSQL SELECT states equal ORDER BY rows have implementation-dependent order: https://www.postgresql.org/docs/current/sql-select.html . Native read_chat_usage already documents model/phase byte order, null phase first. TS SQL now matches it with COLLATE C and NULLS FIRST. Non-tied JSON fixture files compare byte-identically (904bytes).
