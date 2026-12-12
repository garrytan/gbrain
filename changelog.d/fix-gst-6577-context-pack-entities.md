**Parse JSON-encoded entity arrays and reject malformed JSON array strings in `context_pack` (GST-6577).**

### Fixed
- Shared the CLI JSON-string-array parser with `parseEntityList` so `context_pack` and `delta` decode stringified JSON entity arrays cleanly instead of splitting quotes and brackets on commas, while keeping legitimate CSV inputs and bracket-prefixed titles intact.
- Rejected malformed or non-string JSON array strings passed to `entities` with a typed `invalid_params` error (`protocol_version` 1) without echoing raw caller input.
