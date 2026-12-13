## TL;DR — BLOCKER

**The number-formatting fix is correct for the tested inputs.** Both implementations make identical batching decisions for the supplied parity cases, and their expected errors match master.

However, I found one pre-existing, uncovered discrepancy involving a valid nested JSON object that can still change which row's error wins. This blocks an unconditional claim of manifest batching parity.

There is also a one-byte distinction between the batching counter and the actual serialized JSON size on **both** implementations.

## Findings

### Blocker — A valid opaque JSON object can still change the batch boundary

Consider this otherwise valid `ManifestRowInput` override:

```ts
{ outline: [{ "$serde_json::private::RawValue": "0" }] }
```

The TypeScript encoding occupies **40 bytes**. Rust's decoding path interprets the reserved key as a serialized raw JSON value, producing `[0]`, which occupies **3 bytes**.

The source trace is:

- `rust/crates/gbrain-store/Cargo.toml:13-15` enables `serde_json`'s `raw_value` feature.
- `rust/crates/gbrain-napi/src/families/page_body.rs:65-73` accepts the input as a `Value` and deserializes it into manifest rows.
- `rust/crates/gbrain-napi/src/store_binding.rs:99-100` uses `serde_json::from_value`.
- `rust/crates/gbrain-store/src/page_body.rs:189-198` decodes all four opaque columns through `de_value`.
- `rust/crates/gbrain-store/src/jsonb.rs:53-54` invokes `Value::deserialize`.
- The pinned `serde_json-1.0.157/src/value/de.rs:125-135,1375-1380` recognizes that reserved key and parses its contents. The token is defined in `src/raw.rs:358`.

Using the parity test's `edgeRows` construction with this override and `pastEdge = 1` gives:

| | TypeScript | Rust |
|---|---:|---:|
| Accounted bytes | 4,194,305 | 4,194,268 |
| Statements | 2 | 1 |
| Winning error | `22003` | `22P05` |

I verified the JavaScript lengths with a read-only Bun expression. The Rust outcome follows from the pinned dependency source. Native execution remains **unverified**.

This discrepancy predates the two commits. The ordinary segmenter generates fixed object keys (`src/core/page-body/segmenter.ts:133-160`), so practical exposure is limited. The public manifest input nevertheless permits this value.

Neither the parity cases nor the TSV covers it.

### Should fix — The test describes the batching counter as the actual JSON document size

Both implementations use the same conservative accounting.

| Operation | TypeScript | Rust |
|---|---|---|
| Initial brackets | 2 | 2 |
| Per-row charge | UTF-8 length + 1 | UTF-8 length + 1 |
| Byte comparison | `>` | `>` |
| Row comparison | `=== 500` | `== 500` |
| Oversized first row | Accepted alone | Accepted alone |

Evidence:

- `src/core/batch-rows.ts:204,216-230`
- `src/core/page-body/limits.ts:66-69`
- `rust/crates/gbrain-store/src/page_body.rs:2304-2305,2388-2408`
- `test/engine-parity/segmented-body.test.ts:772-806`

For any nonempty batch of `n` rows:

```text
Accounted bytes = 2 + sum(row lengths) + n
Actual bytes    = 2 + sum(row lengths) + n - 1
```

The final row is charged a comma that `rows.join(',')` never emits.

I independently calculated the lengths for the `outline: [1e10]` fixture using Bun.

| Actual candidate JSON bytes | Accounted bytes | Both implementations |
|---:|---:|---|
| 4,194,303 | 4,194,304 | Keep both rows |
| 4,194,304 | 4,194,305 | Split before row 1 |
| 4,194,305 | 4,194,306 | Split before row 1 |

Consequently:

1. **Exactly 4,194,304 accounted bytes:** both keep the row.
2. **Exactly 4,194,304 actual JSON bytes:** both split.
3. **Exactly 4,194,305 actual JSON bytes:** both split.

The test correctly pins master's behavior. Its comments should distinguish accounted bytes from emitted bytes. Changing Rust's accounting alone would introduce a regression.

### Confirmed — Error precedence matches master

I checked the local `master` reference at `6d413dd17d`. Its batching helper, manifest SQL and staging limits match the checked commit.

| Parity fixture | PGLite | Postgres | Rust |
|---|---|---|---|
| `fit`, 4,194,304 accounted bytes | Row 1 — `22P05` | Row 1 — `22P05` | Row 1 — `22P05` |
| `past`, 4,194,305 accounted bytes | Row 0 — `22003` | Row 0 — `22003` | Row 0 — `22003` |

**SQL arms.** Both delegate to the shared implementation (`src/core/pglite-engine.ts:2805`, `src/core/postgres-engine.ts:2948`). The complete statement parameter is cast through `::text::jsonb` before `jsonb_to_recordset` converts `seq` to `int` (`src/core/engine-sql/page-body.ts:148-159`).

Within one statement, the escaped NUL therefore wins. Across statements, the first statement encounters the integer overflow before the second executes.

**Rust arm.** `page_body.rs:1324-1337` scans the current batch for NULs before preparing its rows. `page_body.rs:2491-2500,568-575` checks the integer range. `src/core/rust-engine/store-errors.ts:79-86,120-129` reconstructs the expected SQLSTATE and message.

The expected values at `test/engine-parity/segmented-body.test.ts:691-694,806` are correct.

### Uncovered-difference — Serialization and input conversion

The new counter operates on an already-decoded `serde_json::Value`. Some JavaScript distinctions disappear before it runs.

| Input or behavior | Comparison | Coverage |
|---|---|---|
| Finite numbers | ECMAScript decimal and exponent layout agrees, including the `1e-6` and `1e21` transitions. | Parity and TSV |
| `-0` | Both produce `0`. | Parity and TSV |
| Whole numbers outside i32 in opaque JSON | Converted through `f64` and counted without `.0`. | Parity and TSV |
| Fractions, subnormals, maximum finite double | No discrepancy found. | Parity and TSV |
| `NaN`, `±Infinity` | JavaScript JSON emits `null`. The native binding rejects these before counting. `js_number_text` itself implements their `String(n)` spellings. | Neither |
| Lone UTF-16 surrogates | JavaScript emits a six-byte escape. Rust `&str` cannot represent the original surrogate. Exact Bun native conversion is **unverified**. | Neither |
| Valid surrogate pairs, non-ASCII, supplementary characters | UTF-8 byte lengths agree. | Parity |
| U+2028, U+2029, DEL and `/` | Both leave them raw. | Parity |
| Quotes, backslashes and controls | Both use the appropriate two-byte or six-byte escapes. | Parity and Rust unit cases |
| Nested object key order | Rust sorts keys into jsonb order. JavaScript uses its property enumeration order. Total byte length is unchanged. | Nested parity cases indirectly |
| Explicit `null` | Four bytes on both sides. | Parity and Rust unit cases |
| Missing or `undefined` top-level nullable/opaque fields | JavaScript omits the property. Rust's defaulted fields are counted as explicit `null`. Outside the declared required-field contract. | Neither |
| Nested object property with `undefined` | Both omit it through the native object's `get_inner` conversion. | Neither |
| Array holes or `undefined` array elements | JavaScript writes `null`. The binding rejects `undefined` array elements. | Neither |
| Typed integer columns outside the binding's integer range | JavaScript can serialize them, while Rust may reject the floating-point representation during `i64` deserialization. | Neither for manifest scalar fields |
| Reserved raw-value object key | Rust can reinterpret the object before counting, as described above. | Neither |
| Excessively deep or numerous nested values | Native conversion imposes depth and node limits before batching. | Neither |

Evidence:

- `rust/crates/gbrain-store/src/js_number.rs:15-103`
- `rust/crates/gbrain-store/src/jsonb.rs:17-54`
- `rust/crates/gbrain-store/src/page_body.rs:174-205`
- `src/core/page-body/types.ts:49-80`
- `napi-3.16.2/src/bindgen_runtime/js_values/serde.rs:14-24,151-198,221-239,272-278,375-399`
- `napi-3.16.2/src/bindgen_runtime/js_values/object.rs:843-870`
- `napi-3.16.2/src/bindgen_runtime/js_values/string.rs:51-85`

The fixture contains **394 distinct finite bit patterns**. The Rust test checks spelling, standalone length and array length. The TypeScript test checks both `String(n)` and `JSON.stringify(n)` against each expected spelling (`js_number.rs:109-134`, `test/rust-js-number-cases.test.ts:10-29`).

### Confirmed — Field-by-field manifest encoding

All 22 SQL keys match in spelling and declaration order.

| Fields | Result |
|---|---|
| `page_id`, `occurrence_id`, `gen_from`, `seq` | Matching integer encoding for accepted inputs |
| `region`, `source_id`, `cut_kind` | Matching valid UTF-8 string encoding |
| `sha256`, `hash_state` | Matching lowercase hexadecimal encoding |
| `byte_start`, `byte_len`, `line_start`, `line_count` | Matching integer encoding for accepted inputs |
| `static_proj_bytes`, `static_proj_lines` | Matching integer encoding for accepted inputs |
| `entry_state`, `protected_regions`, `facts_slots`, `outline` | Correct recursive count for faithfully decoded JSON values |
| `date_min`, `date_max`, `staging_id` | Matching string or explicit-null encoding |

`gen_to` is correctly excluded.

Rust serializes four unit placeholders as `null`, subtracts exactly 16 bytes, adds the four recursively calculated lengths, then adds the per-row comma charge. The arithmetic is correct.

Evidence: `src/core/engine-sql/page-body.ts:139-147`, `src/core/rust-engine/store-members/page-body.ts:100-107`, `rust/crates/gbrain-store/src/page_body.rs:2310-2389`.

### Nit

No additional nits.

## Files read

**All seven changed files**

- `rust/crates/gbrain-store/src/page_body.rs`
- `rust/crates/gbrain-store/src/js_number.rs`
- `rust/crates/gbrain-store/src/js_number_cases.tsv`
- `rust/crates/gbrain-store/src/lib.rs`
- `rust/scripts/store-boundaries/domains.tsv`
- `test/engine-parity/segmented-body.test.ts`
- `test/rust-js-number-cases.test.ts`

**Supporting repository files, relevant sections**

- `CLAUDE.md`
- `src/core/{batch-rows,engine,pglite-engine,postgres-engine,rust-engine}.ts`
- `src/core/engine-sql/page-body.ts`
- `src/core/page-body/{types,limits,ingest,splice,segmenter}.ts`
- `src/core/page-window/window.ts`
- `src/core/rust-engine/{store,store-errors,call-snapshot}.ts`
- `src/core/rust-engine/store-members/{common,page-body}.ts`
- `test/helpers/page-body-fixtures.ts`
- `rust/Cargo.lock`
- `rust/crates/{gbrain-store,gbrain-napi}/Cargo.toml`
- `rust/crates/gbrain-store/src/{jsonb,pg_input,error}.rs`
- `rust/crates/gbrain-store/tests/page_body.rs`
- `rust/crates/gbrain-napi/src/{store_binding,boundary_props,families/page_body}.rs`
- `rust/docs/store/page_body.md`

**Locally cached dependency sources**

- `napi-3.16.2` — `serde.rs`, `object.rs`, `string.rs`
- `serde_json-1.0.157` — `value/de.rs`, `number.rs`, `raw.rs`, `ser.rs`
- `serde_core-1.0.230` — `de/impls.rs`
- `zmij-1.0.23` — `lib.rs`

No files edited, builds performed, test suites executed, or state-changing Git commands run. The recorded red/green/revert-red results remain independently **unverified**.

## Risk score — 4/10

The finite-number fix and tested boundary behavior look sound. The remaining risk comes primarily from pre-existing native input conversion differences, including the demonstrated 37-byte discrepancy for a valid opaque JSON object.