# kept() Some direction: direct test

`vorflux/part8-rawvalue-final-red` = `198ac380456d7478134b40916e59b3af6ce69ad0` (pushed, ls-remote checked). Test only, routing code untouched.

`rust/crates/gbrain-store/src/jsonb_exact_tests.rs` `part8_reserved_key_beside_lost_digits_keeps_text_directly`: 3 shapes (nested data with reserved key + price 1.50; top-level reserved key + price; reserved key wrapping {"price":1.50}). Asserts `Exact::with_text(...).kept()` is Some and that the kept text and `pg_text()` equal Postgres 16 `::jsonb::text`, for example `{"price": 1.50, "$serde_json::private::RawValue": "0"}`.

jsonb_exact::tests 16 passed, compiled wt-fred (`native.log`); fmt 0 (`fmt.log`).
