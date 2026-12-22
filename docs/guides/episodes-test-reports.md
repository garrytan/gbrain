# Engineering Episodes: Test Reports (Bun JUnit XML)

Convert completed Bun JUnit XML reports and an immutable job binding JSON file into safe, normalized `engineering-event/v1` rows without launching tests or reading raw diagnostics.

**Say to your agent:** *"Convert this completed Bun JUnit XML and job manifest into engineering episode events"* (runs `gbrain episodes report`).
**Say to your agent:** *"Check whether the cache test failure recurred on the same variant after the fix"* (runs `gbrain episodes query --view recurrence`).

## What `episodes report` accepts and rejects

- **Accepted input:** Completed Bun JUnit XML (`bun test --reporter=junit --reporter-outfile=...`) paired with a validated `engineering-report-job/v1` job object (example: `test/fixtures/episodes/job.json`).
- **Structural markers only:** Reads `<testsuites>`, `<testsuite>`, `<testcase>`, `<failure>`, `<error>`, `<skipped>`, and numeric `tests`/`failures`/`errors`/`skipped`/`assertions`/`time` attributes. Raw failure text, stack traces, file paths, hostnames, `<system-out>`, `<system-err>`, and `<properties>` are discarded and never stored or echoed in errors.
- **Never executes tests:** Pure offline conversion from an already-completed JUnit report.
- **Rejected fail-closed:**
  - TAP-only text (returns `unsupported_format`, never passes).
  - Empty, truncated, unbalanced, DTD/entity-bearing, or zero-test XML.
  - Any count mismatch between declared `tests`/`failures`/`errors`/`skipped` and observed testcases at the root or any nested `<testsuite>`.
  - Contradictory markers (e.g. `<failure>` plus `<skipped>`) or unsupported child elements inside `<testcase>`.
  - Unlisted keys, depth > 8, payloads > 64 KiB, non-finite measurements, threshold unit mismatches (no unit conversion), scope mismatches, or unmapped dictionary tokens in `job`.
  - Do not submit planning or review records as test reports. They do not establish which tests ran and can contain private text.

## Job JSON shape (`engineering-report-job/v1`)

See `test/fixtures/episodes/job.json` for a complete synthetic example.

### Top-level keys

| Key | Required | Purpose |
|---|---|---|
| `schema_version` | Yes | Must be `"engineering-report-job/v1"`. |
| `manifest` | Yes | Immutable binding for release order, run, session, worker, attempt, variant, commit, and predecessor lineage. |
| `test_map` | No | Exact raw JUnit case key (`"suite > case"` or `"case"`) to safe dictionary `test_id` token. Every target token must exist in the project dictionary. |
| `recipe` | No | Optional job result sidecar for an `experiment_attempt` with finite measurement, exact unit, optional threshold, and optional producer-declared `reason`. |
| `correction` | No | Optional explicit `correction` event linking passing/failing tests to a prior `target_id`. |
| `verification` | No | Optional explicit `verification` observation linked to a `target_id` (never self-declares `verifier_id`; independent verifier authority comes only from enrollment policy). |
| `skill` | No | Optional `skill_event` (`skill_id`, `revision`, `stage`); `stage: "applied"` requires an explicit `step_id`. |

### `manifest` fields

| Field | Required | Format / rule |
|---|---|---|
| `release_order` | Yes | Positive integer (`>= 1`). Monotonic release ordinal within `producer_stream`. |
| `producer_stream` | Yes | Safe identifier matching `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`. |
| `run_id`, `session_id`, `worker_id` | Yes | Safe opaque handles for cross-adapter joins. |
| `attempt` | Yes | Positive integer (`>= 1`). |
| `variant` | Yes | Safe dictionary token (must exist in project dictionary). |
| `commit` | Yes | 40-character lowercase hex commit SHA (mapped to `after_commit`). |
| `producer` | No | Safe producer token (defaults to `"junit"`). |
| `scope` | No | Optional `{ source_id, tenant, project, room }` cross-check; any supplied field must match the target scope exactly. |
| `before_commit`, `after_commit` | No | 40-char lowerhex SHA (`after_commit`, when set, must match `commit`). |
| `parent_run_id`, `predecessor_event_id` | No | Safe opaque handle or `null` proving cross-run ancestry. |
| `retry_of`, `task_id`, `turn_id`, `call_id`, `step_id`, `revision` | No | Safe opaque handles. |
| `pipeline`, `model`, `runtime` | No | Safe dictionary tokens (each must exist in project dictionary). |
| `occurred_at` | No | UTC ISO-8601 string ending in `Z`, or `null` (never invented; `null` records `"occurred_at"` in `unknown_fields`). |
| `seq_start`, `pr_number` | No | Positive integers. |
| `artifact_ref`, `artifact_hash` | No | Safe opaque handle (never a filesystem path) and 64-char lowercase hex SHA-256 digest. |
| `strict_dictionary` | No | Boolean (default `false`). When `true`, unmapped JUnit testcases fail with `unmapped_token` instead of omitting `test_id`. |

### `recipe` fields (optional job result sidecar)

| Field | Required | Format / rule |
|---|---|---|
| `experiment_id` | Yes | Safe opaque handle. |
| `hypothesis`, `control`, `unit` | Yes | Safe dictionary tokens. |
| `measurement` | Yes | Finite number (`Number.isFinite`). |
| `objective`, `alternative`, `setup`, `variable`, `applicability` | No | Safe dictionary tokens. |
| `threshold` | No | `{ op: "lt"\|"lte"\|"gt"\|"gte"\|"eq", value: number, unit: string }`. `threshold.unit` must equal `recipe.unit` exactly (no unit conversion). |
| `outcome` | No | `"passed" \| "failed" \| "discarded" \| "abandoned" \| "unknown"`. |
| `reason` | No | Producer-declared dictionary token. Optional: omitted or `null` leaves `reason` unset and records `"reason"` in `unknown_fields`. |
| `provenance` | No | `"observed"` (default) or `"agent_reported"`. |
| `cited_test_ids` | No | 1–32 mapped `test_id` tokens that actually executed in the JUnit XML. |
| `valid_until` | No | Stated conclusion expiry as UTC ISO-8601 `Z` timestamp (never invented; independent of storage retention). |

## Event mapping and invariants

| JUnit / job source | Emitted `kind` | `provenance` | Key fields |
|---|---|---|---|
| Passing `<testcase>` | `test` | `observed` | `status: "passed"`, `tool: "junit"`, `tool_exit_ok: true`, mapped `test_id` |
| `<testcase>` with `<failure>` | `test` | `observed` | `status: "failed"`, `tool: "junit"`, `error_code: "test_failed"`, `tool_exit_ok: false`, `unknown_fields` includes `"reason"` |
| `<testcase>` with `<error>` | `test` | `observed` | `status: "error"`, `tool: "junit"`, `error_code: "test_error"`, `tool_exit_ok: false`, `unknown_fields` includes `"reason"` |
| `<testcase>` with `<skipped>` | `test` | `observed` | `status: "unknown"` (never `passed`), `result.skipped: true` (`result.todo: true` when `message="TODO"`) |
| Unmapped `<testcase>` | `test` | `observed` | `test_id` omitted, `unknown_fields` includes `"test_id"`, deterministic `event_id` based only on structural slot (never hashes raw test name) |
| `job.recipe` | `experiment_attempt` | `observed` / `agent_reported` | Cites executed JUnit test events; preserves producer-declared `reason` or marks `"reason"` in `unknown_fields` |
| `job.recipe.threshold` | `verification` | `derived` | Separate row citing `[experiment_attempt.event_id]`; `verdict: "supports" \| "contradicts"`; `reason` always unset and marked in `unknown_fields` |

- **Threshold breach is never a stated reason:** A failing threshold emits a separate `provenance: "derived"` verification citing the `experiment_attempt`. If `recipe.reason` is omitted, both the attempt and the derived row report `"reason"` in `unknown_fields`.
- **Recurrence requires lineage, not job ordinal:** Use `variant`, `before_commit`/`after_commit`, and `parent_run_id`/`predecessor_event_id` (or a certified serial `pipeline`) so parallel old checkouts, unrelated variants, or unjoined runs never trigger false recurrences.
- **Bounds:** Every emitted event is validated to `<= 4096` UTF-8 bytes and `<= 32` citations. When a report has more than 32 testcases and `cited_test_ids` is omitted, failed/errored cases are cited first and `"cited_event_ids"` is recorded in `unknown_fields`.
- **Reference tests:** See `test/episodes-report.test.ts` for real Bun JUnit execution proofs, paired with/without-reason checks, A-fail/B-pass/C-fail succession, negative controls, and privacy canary tests.
