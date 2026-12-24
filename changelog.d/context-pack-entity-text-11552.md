<!-- behavior-change: context_pack_entity_text_11552 -->

### Fixed
- `context_pack` and `delta` now read an entity list that arrives as JSON text, such as `'["people/alice-example", "companies/acme-example"]'`, the same way as a real list. They used to split it at every comma, brackets and quotes included, and answer with the wrong cards or none, without an error. Text that starts like a JSON list but isn't a list of strings is now refused with `invalid_params` and an example of both forms. Comma-separated names work as before, including names like `[Draft] Q1`.
