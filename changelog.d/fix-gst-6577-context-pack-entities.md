**Parse JSON-encoded entity arrays and reject malformed JSON array strings in `context_pack` (GST-6577).**

### Fixed
- Shared the CLI JSON-string-array parser with `parseEntityList` so `context_pack` and `delta` decode valid JSON-encoded entity arrays cleanly instead of splitting quotes and brackets on commas, while keeping legitimate CSV inputs, wikilinks, and closed bracket-tag titles such as `[Draft] Q1` and `["Q1"] Report` intact.
- Rejected recognizable malformed or non-string JSON array strings passed to `entities` with a typed `invalid_params` error (`protocol_version` 1) and actionable guidance without echoing raw caller input.
