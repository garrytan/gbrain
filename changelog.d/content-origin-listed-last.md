**Small models save facts again without inventing field names.**

### Fixed
- `remember` now lists `content_origin` after its other fields. With the field listed before `fact` and `provenance`, a small model made up names such as `provenance_note`, and gbrain refused those saves. The field, its values and its text are the same.
