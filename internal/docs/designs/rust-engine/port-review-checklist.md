# Rust port review checklist

Review briefs for Rust engine PRs point here. The TypeScript engines (PGLite and Postgres) are the reference, and
the Rust engine must give the same answer through the CLI, JSON, MCP and markdown. Deterministic results match
byte for byte; ranked results follow the comparison rules under "What is compared" in
[RUST_ENGINE.md](../RUST_ENGINE.md).

## The question every reviewer answers

**What does this Rust code do differently from the TypeScript (or the SQL it replaces) that no parity case checks?**

For each difference you find, name the input that shows it, the Rust `file:line`, the TypeScript or SQL
`file:line` it mirrors, and whether any test in `test/engine-parity/` or the Rust tests feeds that input. A
difference that a parity case already pins is not a finding. A difference with no case is a finding even if it
looks harmless, because the next change can make it visible.

Ask a second question too: **which input would make this code panic, and what does the caller then see?** A panic
in the store is caught by `guard` in `rust/crates/gbrain-napi/src/error.rs` and reaches JavaScript as an
`internal_error`, not as the typed error the TypeScript engines throw. Work on a detached thread, such as the
keyword index builder in `rust/crates/gbrain-store/src/keyword/index_build.rs`, does not run under `guard`: check
how a panic there becomes visible.

One exception: the [search features that stay out of the rewrite](../../../../docs/architecture/rust-roadmap.md#search-features-that-stay-out-of-the-rewrite). A difference that comes only from one of them isn't a finding.

## Traps to check

Each line names a place where Rust and JavaScript (or Postgres) usually disagree. Check every one the diff touches.

| Area | JavaScript or Postgres does | Plain Rust does | What to look for |
|---|---|---|---|
| Trim | JS `trim()` removes U+FEFF and keeps U+0085. Postgres `btrim` removes only spaces unless told otherwise. | `str::trim()` removes U+0085 and keeps U+FEFF. | A plain `.trim()` on text that a TypeScript `.trim()` or a SQL `btrim`/cast also handles. |
| Whitespace tests | JS `\s` holds U+00A0 and U+FEFF but not U+0085. Postgres `[[:space:]]` depends on the provider and locale: PGLite holds U+0085 and not U+1680, while a Postgres `en_US.utf8` database holds U+1680 and not U+0085. | `char::is_whitespace` uses Unicode White_Space, which holds U+0085 and U+00A0 and excludes U+FEFF. | `is_whitespace` on a parity path. For a fingerprint, use `WithdrawalMatcher` in `rust/crates/gbrain-store/src/trust/fingerprint.rs`, which picks the rule for the seeded database. |
| Lower and upper case | JS `toLowerCase()` maps U+0130 to "i" plus a combining dot. Postgres `lower()` depends on the provider and locale; PGLite maps each character on its own (U+0130 gives "i") and keeps some characters unchanged. | `to_lowercase()` follows the Rust toolchain's Unicode tables; `to_ascii_lowercase()` changes ASCII only. | Any case change, and an ASCII-only change where TypeScript lowercases fully. |
| Case-insensitive match | JS `/i` without `u` does not match U+212A (Kelvin) to "k"; Postgres `ILIKE` follows the database locale. | Rust `(?i)` uses Unicode simple case folding, so U+212A matches "k". | A regex or comparison that ignores case. |
| Number printing | JS prints `1e21` as `1e+21` and `-0` as `0`; `JSON.stringify(NaN)` is `null`. | `f64` `Display` prints `1000000000000000000000`, `-0`, `NaN`. | `to_string()` or `format!` of a float that reaches output. |
| Rounding | JS `Math.round(-2.5)` is `-2`; `toFixed` rounds the binary value. | `f64::round(-2.5)` is `-3`. | `.round()` on a value TypeScript rounds. |
| Sort order | JS default `sort()` compares UTF-16 code units; Postgres `ORDER BY text` uses the collation. | `str` `Ord` compares UTF-8 bytes, which differs above U+FFFF. | A sort or `min`/`max` over text; ties without a stable tie-break. |
| String length and offsets | JS `length`, `slice` and `substring` count UTF-16 code units. Postgres `length` counts characters. | `len()` counts UTF-8 bytes; slicing at a non-boundary panics. | Truncation, snippets, offsets and limits on text. |
| Object key order | JS objects put integer-like keys ("2", "10") first in numeric order, then insertion order. Postgres `jsonb` sorts keys by length, then bytes. | `serde_json` with `preserve_order` keeps insertion order. | JSON built or re-serialized in Rust that TypeScript or `jsonb` would reorder. |
| Lone surrogates | A JS string can hold "\uD800". | A Rust `String` cannot; what the binding receives instead depends on the runtime (usually U+FFFD). | Text that round-trips through the binding and is compared or hashed. |
| Unicode normalization | Neither JS nor Postgres normalizes by default. | Neither does Rust, unless a crate adds it. | Any `nfc`/`nfkc` call, and comparisons of NFC vs NFD text. |
| Dates | JS `Date.parse` accepts many loose forms; Postgres `timestamptz` parsing has its own rules and zone table. | A hand-written parser accepts what it was written for. | Date parsing and printing, time zones, sub-millisecond digits. |
| Defaults | A missing TypeScript field is `undefined`, which JSON drops. | `#[derive(Default)]`, `unwrap_or_default()` and trait default bodies fill in a value. | Silent defaults where TypeScript leaves a field out or throws. |
| Errors | TypeScript throws a typed error with a code. | `unwrap`, `expect`, `unreachable!` and slicing panic. | A panic reachable from bad or old data, such as a dangling row. |

## Where the shared rules live

Prefer the existing helpers to a new hand copy, and say so when a diff adds a copy.

- JavaScript number printing: two private `js_number` copies, in `rust/crates/gbrain-store/src/vectors.rs` and
  `facts.rs`, that do not agree: the vector copy prints 1e-7 as `1e-7` but -0 as `-0`, and the fact copy prints
  1e-7 as `0.0000001`. Before reusing or merging them, test 1e-7, 1e21 and -0 against the TypeScript output.
- Postgres `lower()`: `pg_lower` in `rust/crates/gbrain-store/src/cli_reads/pg_text.rs` and `keyword/stem.rs`, and
  `pg_lower_char` in `facts.rs` and `trust/fingerprint.rs`.
- Postgres `btrim` and PGLite's `[[:space:]]`: `btrim` and `is_pg_space` in `rust/crates/gbrain-store/src/cli_reads/pg_text.rs`;
  the edge-trim set `EDGE_SPACE` in `rust/crates/gbrain-store/src/facts/privacy.rs`.
- `jsonb` key order: `order` in `rust/crates/gbrain-store/src/jsonb.rs`.
- UTF-16 order: the private `utf16_cmp` in `rust/crates/gbrain-store/src/link_queries/relationship_refresh.rs`.

## Source

The question and several traps come from rust-anything (https://github.com/erkamyaman/rust-anything, MIT license),
a toolkit for porting code to Rust. Its "review before done" step asks a fresh reviewer what the port does
differently that no case checks, and its `languages/typescript.md` lists JavaScript traps. gbrain uses the ideas,
not the tool.
