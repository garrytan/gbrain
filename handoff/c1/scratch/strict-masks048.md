# EMBER-c1-048 strict exact-mask audit

## Verdict

PASS for the approved scope. The supplied PGLite and Rust raw outputs match exactly after masking only 13 explicit generated-ID/timestamp fields. No path, port, generic UUID/time regex, metadata field, non-generated ID, object key, or array element was masked. MCP comparison selected every `requested_verb: "get"` row (one row in each capture), decoded `response.content[].text` JSON, and retained row/array order.

## Exact mask allowlist and observed values

| Surface | JSON path | Value class | PGLite | Rust |
|---|---|---|---|---|
| MCP get row 0 | `$.response.content[0].text.knowledge_revision` | generated UUID | `82590630-33ef-4ad7-839d-8d1859b62de1` | `cf2de19e-14a3-4ad0-8251-b32edf95aeb2` |
| MCP get row 0 | `$.response.content[0].text.text_projection_revision` | generated UUID | `82590630-33ef-4ad7-839d-8d1859b62de1` | `cf2de19e-14a3-4ad0-8251-b32edf95aeb2` |
| MCP get row 0 | `$.response.content[0].text.revision` | generated UUID | `82590630-33ef-4ad7-839d-8d1859b62de1` | `cf2de19e-14a3-4ad0-8251-b32edf95aeb2` |
| MCP get row 0 | `$.response.content[0].text.created_at` | generated ISO-8601 timestamp | `2026-12-13T09:43:36.531Z` | `2026-12-13T09:44:52.436Z` |
| MCP get row 0 | `$.response.content[0].text.updated_at` | generated ISO-8601 timestamp | `2026-12-13T09:43:36.531Z` | `2026-12-13T09:44:52.436Z` |
| MCP get row 0 | `$.response.content[0].text.ingested_at` | generated ISO-8601 timestamp | `2026-12-13T09:43:36.531Z` | `2026-12-13T09:44:52.436Z` |
| CLI remember | `$.request_id` | generated UUID | `b9cc2904-5e62-4e3e-a35e-6bdfcde48857` | `c7998e6c-8732-4043-b6ad-e7faa424eefc` |
| CLI remember | `$.write_request.request_id` | generated UUID | `b9cc2904-5e62-4e3e-a35e-6bdfcde48857` | `c7998e6c-8732-4043-b6ad-e7faa424eefc` |
| CLI remember | `$.created_at` | generated ISO-8601 timestamp | `2026-12-13T09:43:41.054Z` | `2026-12-13T09:44:54.781Z` |
| CLI remember | `$.updated_at` | generated ISO-8601 timestamp | `2026-12-13T09:43:41.212Z` | `2026-12-13T09:44:54.834Z` |
| CLI remember | `$.write_request.created_at` | generated ISO-8601 timestamp | `2026-12-13T09:43:41.054Z` | `2026-12-13T09:44:54.781Z` |
| CLI remember | `$.write_request.updated_at` | generated ISO-8601 timestamp | `2026-12-13T09:43:41.212Z` | `2026-12-13T09:44:54.834Z` |
| CLI recall | `$.facts[0].created_at` | generated ISO-8601 timestamp | `2026-12-13T09:43:41.212Z` | `2026-12-13T09:44:54.834Z` |

## Results

- `bun /var/tmp/c1/strict-masks048.ts` — PASS: 3 scoped surfaces, 13 masks, 0 unapproved differences.
- Allowlist control — PASS: replacing only `$.facts[0].created_at` with another ISO timestamp retained PASS.
- Non-generated-data control — PASS: replacing recall fact text with `Alice Example prefers coffee` failed at `$.facts[0].fact`.
- Array-order control — PASS: swapping embedded MCP `tags` values failed at `$.response.content[0].text.tags[0]` and `[1]`.

No mismatch beyond generated IDs/timestamps was found in the requested MCP get, CLI remember, and CLI recall surfaces. Therefore there is no test-first implementation finding for this scope.

## Checker contract

`/var/tmp/c1/strict-masks048.ts` reads `/var/tmp/c1/execution-fd8d0189/raw` by default; pass `--raw <directory>` for another capture. It returns JSON and exits 0 only when every selected surface matches after the listed exact paths are masked. The comparator rejects reordered arrays and shape/key/value differences, including metadata. It decodes JSON only from MCP `response.content[].text`, not from arbitrary strings.

## Unit-test audit

No repository code or test files were changed in this read-only C1 audit. The standalone checker was verified by executed positive and negative mutation controls above; no repository unit-test coverage gap applies to this evidence-only deliverable.

## Setup

No service, test process, repository file, Git state, configuration, or evidence input was modified. The audit used the supplied raw captures only.
