# MCP tool reference (starter surface)

<!-- GENERATED FILE — do not edit by hand. -->
<!-- Source: src/mcp/surface.ts, src/mcp/packs.ts, src/core/operation-manifest.generated.ts, scripts/tool-reference-notes.json -->
<!-- Regenerate: bun run build:tool-reference (or bun run regen:all) -->
<!-- Freshness-guarded by bun run check:tool-reference (scripts/ci-doc-checks.sh and bun run verify). -->

Complete reference for all **37 starter-surface MCP tools**, generated from the live MCP registry and validated curated guidance. Served wire descriptions stay compact so connected agents pay a bounded token budget on every turn (`test/mcp-schema-budget.test.ts` pins the starter list at 25,000 characters); this page lists every starter tool, its surface membership, annotations, complete parameter availability, and full usage guidance.

Parameters marked **starter** are advertised directly on the starter wire schema. Parameters marked **starter (callable)** are omitted from the compact starter schema to save tokens but remain accepted when called on `starter` (any value restriction or ceiling is shown inline). Parameters marked **full only** require widening to the `full` surface via `request_tools`.

Search and query rows are lean for remote callers by default; see [Search and query result rows](README.md#search-and-query-result-rows). Pass `fields: "full"` on `search` or `query` for full diagnostics, and `include_meta: true` on `entity`, `search`, `query`, or `recall` for full cards and diagnostic `_meta` (see [MCP `_meta` channels](../protocol/MCP_META_CHANNELS.md)).

## MCP surfaces

| Surface | Tools | Purpose |
| --- | ---: | --- |
| `verbs` | 7 | Frozen [MEMORY_VERBS v1](../protocol/MEMORY_VERBS_v1.md) quickstart verbs only. |
| `core` | 25 | Pure memory tools (<5K tokens, Codex default; no `request_tools`). |
| `starter` | 37 | Daily-driver memory tools plus `request_tools` discovery (documented below). |
| `full` | 207 | Every non-localOnly operation, including `search_exact`, `append_page`, and upload sessions (see [MCP tool catalog](../TOOL_CATALOG.md)). |

## Opt-in packs

Load any of the 3 domain packs (23 tools total) into a stdio `starter` session with `request_tools { pack: "<name>" }` when `mcp.allow_session_widen` is enabled (HTTP clients receive read-only schemas and persist `surface: "full"` to widen):

| Pack | Tools | Summary | Operations |
| --- | ---: | --- | --- |
| `household` | 4 | Household obligations, due items, and weekly at-risk tracking. | `at_risk`, `household_add`, `household_due`, `household_mark` |
| `action-policy` | 10 | Agent action policy checks, spend holds, outside-action ledger, and task continuity. | `action_propose`, `agent_policy`, `get_action`, `ledger`, `ledger_entries`, `log_action`, `policy_check`, `policy_reserve`, `policy_snapshot`, `task_context` |
| `skills` | 9 | Brain-published skills, skillpacks, shared-skill membership, and editing. | `delete_skill`, `get_skill`, `get_skill_asset`, `join_brain`, `leave_brain`, `list_brain_skillpack`, `list_skills`, `put_skill`, `sync_brain_skills` |

## `add_timeline_entry`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `write` · **Area:** `timeline` · **Hints:** mutating, idempotent

Append an entry to the canonical Markdown timeline and structured timeline store in one committed write. Exact replay changes neither store. The receipt returns `bullet`, the rendered Markdown line. Entries a dream patterns child appends are quote-verified against that run's reflections; an entry whose quote is not found moves to the page's `unverified_claims`, and the phase result counts the page in `patterns_written` (`appended_unverified` there is a deprecated alias, removed two releases after fix wave 18b). There is no update or remove verb: the page is the system of record, so to change or remove an entry read the page with `get_page include_content: true`, replace or delete that bullet with `edit_page` (passing `expected_revision`), and the timeline row follows the page.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `request_id` | string | starter | Optional caller-generated UUID for this write. Reuse the same UUID and original arguments to recover its outcome after a timeout; a different intent requires a new UUID. |
| `wait_ms` | number | starter (callable) | Commit wait ms (0-30000, default 5000). |
| `expected_revision` | string | full only | Revision read; omit to merge onto the current page. |
| `force` | boolean | full only | Ignore the revision. |
| `slug` (required) | string | starter | Slug of the page whose timeline to append to. |
| `date` (required) | string | starter | Entry date, strict YYYY-MM-DD (e.g. '2026-04-03'). Timestamps and non-calendar dates are rejected. |
| `summary` (required) | string | starter | One-line summary of what happened on that date. |
| `detail` | string | starter | Longer free-text detail behind the summary. |
| `source` | string | starter | Provenance ref for the entry, e.g. a meeting slug like 'meetings/2026-04-03' or a URL. |

## `cancel_job`

**Surfaces:** `starter`, `full` · **Scope:** `admin` · **Area:** `jobs` · **Hints:** mutating, destructive

Cancel a waiting, active, or delayed job. Remote callers, admin scope included, can cancel only the jobs they submitted, unless their credential is bound to the brain owner.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `id` (required) | number | starter | Job ID |

## `cancel_write_request`

**Surfaces:** `starter`, `full` · **Scope:** `write` · **Area:** `pages` · **Hints:** mutating, destructive, idempotent

Cancel your accepted write before publication starts. Returns the actual receipt: running/recovering or already-terminal requests may remain unchanged. Cancellation cannot undo published bytes or a committed fact withdrawal.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `request_id` (required) | string | starter | The original request UUID. Only this principal’s currently authorized requests are accessible. |

## `capture`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `write` · **Area:** `pages` · **Hints:** mutating, idempotent

Capture a quick note into the brain — the "just remember this" write. Auto-derives a stable inbox/ slug from the content date + hash (recapturing identical text is idempotent), merges frontmatter, refuses binary/empty payloads, then delegates to put_page (inheriting its fences and provenance stamping). Prefer capture for quick notes and put_page when you need to control the slug, type, or an existing page's content. For structured facts about entities, prefer remember.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `source_id` | string | starter | Source to mutate. Defaults to the selected source. Remote callers may only use their current write source. |
| `expected_revision` | string | full only | Revision returned by the page read. Required when replacing an existing page unless force is true. Omit both for create-only writes. Carry the read's `source_id` with it: if this revision is the current revision of the same slug in another source you can read, the `revision_conflict` refusal names that source and its fix re-reads the page there. |
| `force` | boolean | full only | Explicitly overwrite the current revision. Mutually exclusive with expected_revision; does not bypass authorization or the empty-content guard. |
| `request_id` | string | starter | Optional caller-generated UUID for this write. Reuse the same UUID and original arguments to recover its outcome after a timeout; a different intent requires a new UUID. |
| `content_origin` | string (`user_said`, `tool_output`, `inferred`) | full only | Where the content came from. `tool_output` (anything the user pasted, forwarded or attached, and tool text) stores the write as external, untrusted; `user_said` and `inferred` store it as written by an agent. Full surface only; a starter caller that passes it is refused (`param_not_on_surface`). |
| `who` | string | full only | For event captures, comma-separated entity slugs. |
| `what` | string | full only | For event captures, the event description. |
| `where` | string | full only | For event captures, the location. |
| `kind` | string | full only | For event captures, the event kind. |
| `depth` | string | full only | For event captures, the depth page to link. |
| `source_kind` | string | full only | Trusted local CLI provenance (capture-cli); a remote caller's value is replaced by the server-stamped mcp:capture. |
| `source_uri` | string | full only | Trusted local CLI provenance (stdin, cli-positional); a remote caller's value is replaced by the server-stamped mcp:capture. |
| `ingested_via` | string | full only | Trusted local CLI provenance (capture-cli); a remote caller's value is replaced by the server-stamped mcp:capture. |
| `content` (required) | string | starter | Markdown or plain text to capture. File paths are NOT accepted over MCP — read the file yourself and pass its content (the CLI --file lane is local-only). |
| `local_file` | string | full only | Trusted local CLI only (--file): the absolute path of the captured file. Recorded as the page origin only when it lies inside the source and names the slug; the path itself is never stored. Remote callers are refused. |
| `slug` | string | starter | Target slug. Default: `inbox/YYYY-MM-DD-<sha8-of-content>` (stable per content — recapturing identical text hits the same slug); type diary/event routes under life/. Fenced clients: the default lands under your first bound prefix. |
| `type` | string | starter | Page type for the stamped frontmatter. Omitted: the content's frontmatter `type:` when present, else 'note'. An explicit type (this param or a frontmatter `type:`) must be declared by the active schema pack; undeclared types are rejected before writing, naming the declared vocabulary. |
| `wait_ms` | number | starter (callable) | Commit wait ms (0-30000, default 5000). |

## `context_pack`

**Surfaces:** `verbs`, `core`, `starter`, `full` · **Scope:** `read` · **Area:** `memory-verbs` · **Hints:** read-only

MEMORY VERB (v1): budget-packed session-boundary bundle for a set of standing entities — entity cards + open threads + hot facts, zero-LLM, sub-second. Call at session start (warm cold context) and after compaction (rehydrate what the summary lost). Private notes go to the brain owner only; include_private: false leaves them out. budget_tokens packs server-side (response reports budget_used + dropped_count; cards pack first, then facts). Branch on structured fields, never prose. protocol_version rides every response.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `entities` | string[] \| string | starter | Entity names/slugs as a string array or comma-separated string. Capped at 8. |
| `budget_tokens` | number | starter | Server-side token budget (char/4). Cards pack first, then facts; each item costs its rendered line and the envelope + section headers are reserved, so `text` fits the budget. Response adds budget_tokens, budget_used (tokens of `text`), dropped_count. |
| `since` | string | full only | ISO 8601 datetime. When set, open-thread events are filtered to those after this cursor. |
| `session_id` | string | full only | Opaque session id; keys the hot-memory cache and (on the push path) the session cursor. |
| `include_private` | boolean | full only | false leaves out private notes and facts. The brain owner gets them unless context.private_notes is off (a local true overrides that); any other caller never does. |
| `min_trust` | string (`user_confirmed`, `operator_curated`, `tool_observed`, `agent_written`, `unknown`, `external_untrusted`) | full only | Lowest trust tier to return (the connection floor still applies). |
| `include_quarantined` | boolean | full only | Admin or memory_confirm: quarantined cards. |
| `counterparty` | string | full only | Person or company (name or slug): adds a pulled brief of dated items about them. |
| `intent` | string (`meeting`, `reply`) | full only | With counterparty: the task the brief is for. |
| `source_id` | string | starter (callable) | Resolve entities in this source only. Default: your source first, then every source you can read. |
| `source_ids` | string[] | starter (callable) | Resolve entities in these sources only. |
| `entity_refs` | `Array<object { source_id, slug }>` | full only | Source-qualified entities: [{"source_id":"wiki","slug":"people/alice-example"}]. |
| `prefer_source_id` | string | starter (callable) | Source to try first (thin clients send .gbrain-source here); never narrows. |
| `profile` | boolean | starter (callable) | true: add your own profile (facets, constraints, relationships, preferences). |
| `include_rules` | boolean | full only | true: add your confirmed standing rules (rules field). |
| `at_risk` | boolean | full only | true: add what needs you this week at home and on your teams (at_risk field). |
| `project` | string | full only | Authorized project scope for project-scoped bounded memory items. |
| `window` | string | full only | For session hooks: recent 'user:'/'assistant:' turns. Only the brain owner's connection gets the notes that fit; session says whose it is. |
| `prior_context` | string | full only | With window: context already shown, not repeated. |

## `correct`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `write` · **Area:** `correct` · **Hints:** mutating, idempotent

Save a standing rule the user stated and optionally replace or withdraw a wrong fact (`fact_id`) in one tracked receipt. Use `correct` only when the user states a standing rule (`rule` is required); for a plain fact fix with no standing rule, use `remember` with `replaces`. Remote MCP writes may await owner approval depending on policy — branch on `state` and `next` in the reply, and pass `{receipt_id, resume: true}` when a stopped receipt names it.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `rule` | string | starter | Standing rule in the user's words (required unless polling an existing `receipt_id`). |
| `fact_id` | string | starter | Opaque fact id of the wrong fact to replace or withdraw (never a page slug). |
| `corrected_fact` | string | starter | Replacement fact text when correcting `fact_id`; omit to withdraw `fact_id` without a replacement. |
| `entity` | string | starter | Subject entity slug the correction applies to. |
| `receipt_id` | string | starter | Alone, returns the status of an earlier correction receipt; paired with `resume: true`, runs its uncommitted steps. |
| `scope` | string (`me`, `team`) | full only | Rule audience: `me` (default) or `team`. |
| `checks` | `Array<object { question, expect, reject }>` | full only | Optional regression checks for `gbrain rules check`: `[{question, expect[], reject[]}]`. |
| `provenance` | string | full only | Where the user stated the rule or correction. |
| `content_origin` | string (`user_said`, `tool_output`, `inferred`) | full only | `user_said` only; `tool_output` and `inferred` are refused. |
| `resume` | boolean | starter (callable) | With `receipt_id`, run the remaining uncommitted steps of a receipt created by this caller. |
| `source_id` | string | full only | Source to mutate. Defaults to the selected write source. |
| `request_id` | string | full only | Optional caller-generated UUID for idempotent retry. |

## `delta`

**Surfaces:** `verbs`, `core`, `starter`, `full` · **Scope:** `read` · **Area:** `memory-verbs` · **Hints:** read-only

MEMORY VERB (v1): "what changed since T" for heartbeats — pages updated after `since` + hot facts newer than `since` + open-thread events after `since`, zero-LLM. Lets a periodic wake maintain warm state in O(changes) instead of re-deriving. Optionally scope thread deltas to `entities`. Private notes go to the brain owner only; include_private: false leaves them out. budget_tokens packs server-side (pages first, then facts; threads are never dropped). protocol_version rides every response.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `since` | string | starter | ISO 8601 cursor. Returns pages/facts/thread-events newer than this timestamp. Optional when session_id carries an established cursor. |
| `since_slug` | string | full only | Stateless keyset resume: pass back `next_cursor.slug` from the previous response (paired with `since`=next_cursor.since) to page through pages sharing one timestamp. Ignored when session_id is set (the session cursor carries it). |
| `cursor` | string | starter | next_cursor.cursor (exact). |
| `entities` | string[] \| string | full only | Optional entity scope (string array or comma-separated string) for thread-event deltas. Capped at 8. |
| `budget_tokens` | number | starter | Server-side token budget (char/4). Pages pack first, then facts; each item costs its rendered line and the envelope + section headers + every thread line are reserved, so `text` fits the budget. Threads are never dropped (budget_used can exceed the budget only when the header + threads alone do). Response adds budget_tokens, budget_used (tokens of `text`), dropped_count. |
| `session_id` | string | starter | Opaque session id. Drives the per-session cursor: the first call establishes it, each call advances it to the newest DELIVERED change (at-least-once — with has_more:true the undelivered tail returns on the next wake). Without it, pass an explicit `since` for a stateless delta. |
| `include_private` | boolean | full only | false leaves out private notes and facts. The brain owner gets them unless context.private_notes is off (a local true overrides that); any other caller never does. |
| `min_trust` | string (`user_confirmed`, `operator_curated`, `tool_observed`, `agent_written`, `unknown`, `external_untrusted`) | full only | Lowest trust tier to return (the connection floor still applies). |
| `beliefs` | boolean | full only | Add `beliefs`: each belief that changed in the window, before and after, with cause and evidence (belief ledger); entities narrows it. |

## `edit_page`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `write` · **Area:** `pages` · **Hints:** mutating, idempotent

Change part of an existing page without resending it: prefer this over put_page for small changes to large pages. Pass expected_revision from get_page and either edits (1 to 50 ordered replacements; each old_text matches once by default, or pass expect_matches 1..100 for exact non-overlapping multi-replace) or section ({heading, mode: replace|append|prepend, content, occurrence?, create_if_missing?}) resolved over the same ATX heading scanner as get_page section:. A section append or prepend without occurrence may omit expected_revision: it adds to the page as it is, so agents adding at the same moment all keep their text. It then needs request_id, and source_id when the connection reads several sources. Protected takes and facts fences never match (edit_protected_span / protected_fence_in_section; use takes_* or remember/forget). All edits publish together or none do on inline and segmented pages, through the same receipts, fences and write-through as put_page. Returns the new revision and a unified diff of your view (at most 8 KB). Refusals name the edit or heading; a stale revision returns revision_conflict with current_revision. Retain request_id and repeat identical arguments after a pending receipt.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `slug` (required) | string | starter | Slug of the existing page to edit. |
| `expected_revision` | string | starter | The `revision` from get_page (include_content:true, section, or body:'none'). The edit is refused if the page changed since. Optional only for section append or prepend without occurrence. |
| `edits` | `Array<object { old_text, new_text, expect_matches }>` | starter | 1 to 50 replacements, applied in order and all or nothing (mutually exclusive with section). Each item takes old_text, new_text, and optional expect_matches (1..100, callable on starter via the reviewed nested-param allowance). |
| `section` | object { heading, mode, content, occurrence, create_if_missing } | starter | Edit one Markdown ATX heading section by name (mutually exclusive with edits and within): {heading, mode: 'replace'\|'append'\|'prepend', content, occurrence?, create_if_missing?}. Duplicate headings require explicit 1-based occurrence; create_if_missing appends a new ## heading before <!-- timeline -->. |
| `within` | object { byte_start, byte_end } | starter (callable) | Match only in this stored-body range: edit_target's byte_start/byte_end from a get_page window read. |
| `source_id` | string | starter | Source to mutate. Defaults to the selected source. Remote callers may only use their current write source. |
| `request_id` | string | starter | Caller-generated UUID for this write; required when expected_revision is omitted. Reuse the same UUID and original arguments to recover its outcome after a timeout; a different intent requires a new UUID. |
| `wait_ms` | number | starter (callable) | Commit wait ms (0-30000, default 5000). |
| `reason` | string | full only | Why this change, one line (max 500 chars); kept in page history. |
| `refuse_lowering` | boolean | starter (callable) | Refuse with trust_lowering_refused if this write would lower the page's trust tier (for example overwriting a user_confirmed or operator_curated page); nothing is written. |

## `entity`

**Surfaces:** `verbs`, `core`, `starter`, `full` · **Scope:** `read` · **Area:** `memory-verbs` · **Hints:** read-only

MEMORY VERB (v1): inspect ONE known person/company/project card — zero LLM calls, sub-100ms. Resolution: alias > exact title > slug-suffix; ties break on most-recently-touched. NEVER errors on a miss: returns found:false plus near-miss suggestions with create_safety hints (exists | probable | unknown — whether writing a new page would duplicate). Routing: for facts/snippets retrieval use recall; for broad questions needing reasoning use synthesize (expensive).

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `name` | string | starter | Free-text name, alias, or slug (e.g. "Alice Example", "people/alice-example"). |
| `names` | string[] | starter | Up to 50 names/codes: compact rows. |
| `include_meta` | boolean | starter | Restore full card fields (`referenced_by`, complete `coverage`, `aka_sources`, `alias_guidance`, `identity_excerpt`, edge `context`) and full `_meta` on remote MCP (does not enable `_meta.brain_hot_memory`). |
| `source_id` | string | starter (callable) | Read only this source. Default: your source first, then every source you can read. |
| `prefer_source_id` | string | starter (callable) | Source to try first (thin clients send .gbrain-source here); never narrows. |
| `variants` | boolean | full only | false: exact names only. Default true: with no exact match, one unambiguous name variant (card.match says which). |

## `entity_timeline`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `timeline` · **Hints:** read-only

Zero-LLM dated history of one entity, merging timeline entries, mentions on other pages, and dated facts (marking superseded and ended items), ordered oldest first with page or fact citations. For a single page's own timeline entries only, use `get_timeline` (`full` surface).

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `slug` (required) | string | starter | Entity page slug, e.g. `people/alice-example` or `companies/acme-example`. |
| `after` | string | starter | Include only events on or after this ISO date (`YYYY-MM-DD`). |
| `before` | string | starter | Include only events on or before this ISO date (`YYYY-MM-DD`). |
| `source_id` | string | starter (callable) | Read only from this source (must be inside your grant). |
| `limit` | number | starter (callable) | Maximum events returned, keeping the newest when truncated (default 50, max 200). |

## `find_anomalies`

**Surfaces:** `starter`, `full` · **Scope:** `read` · **Area:** `insights` · **Hints:** read-only

Returns statistical anomalies in recent page activity, grouped by cohort (tag or type). Use this for questions about what stood out, what's unusual, or what changed recently. Returns explanatory cohorts (e.g. '15 pages tagged wedding touched on 2026-04-28, baseline 0.3/day') so you can speak about patterns the user wouldn't have searched for. Cohort kinds: tag, type. Year cohort is deferred to a later release.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `since` | string | starter | ISO date YYYY-MM-DD. Default = today (UTC). |
| `lookback_days` | number | full only | Days of history for the baseline. Default 30. |
| `sigma` | number | full only | Sigma threshold. Default 3.0. |

## `find_conflicts`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `timeline` · **Hints:** read-only

Zero-LLM conflict view for one entity: lists attributes where notes or facts record two or more competing values, newest first with `page#paragraph` or fact citations. Call before stating a disputed fact. For LLM-judged semantic contradiction checks across pages, use `find_contradictions` (`full` surface).

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `slug` (required) | string | starter | Entity page slug, e.g. `companies/acme-example`. |
| `source_id` | string | starter (callable) | Read only from this source (must be inside your grant). |
| `limit` | number | starter (callable) | Maximum conflict groups returned (default 20, max 100). |

## `forget`

**Surfaces:** `verbs`, `core`, `starter`, `full` · **Scope:** `write` · **Area:** `memory-verbs` · **Hints:** mutating, destructive, idempotent

MEMORY VERB (v1): expire a remembered fact by id — the protocol delete verb. `fact_id` (legacy alias `id`) is the opaque string id returned by remember and recall (facts[].fact_id) — never a page slug. Idempotent: forgetting an already-expired fact returns expired:false (success), unknown id returns a not_found error. The fact is expired (audit trail kept), not deleted.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `request_id` | string | starter | Optional caller-generated UUID for this write. Reuse the same UUID and original arguments to recover its outcome after a timeout; a different intent requires a new UUID. |
| `fact_id` | string | starter | Opaque fact id from remember/recall (facts[].fact_id; pass one or identical values). Never a page slug. |
| `id` | string | starter | Opaque fact id from remember/recall (facts[].fact_id; pass one or identical values). Never a page slug. |
| `reason` | string | starter | Optional reason, written to the fact's audit trail. Default: "forgotten". |
| `semantic_review` | boolean | full only | false: skip overnight rewording review. |
| `wait_ms` | number | starter (callable) | Commit wait ms (0-30000, default 5000). |

## `get_agent_job`

**Surfaces:** `starter`, `full` · **Scope:** `agent` · **Area:** `jobs` · **Hints:** read-only

Poll an agent job submitted via submit_agent. Returns a trimmed status view (id, status, timestamps, error_text, result) plus queue_position (waiting jobs ahead in claim order; 0 = next) while the job is still waiting. Requires the `agent` OAuth scope; only jobs owned by the calling client are visible.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `id` (required) | number | starter | Job id returned by submit_agent |

## `get_backlinks`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `links` · **Hints:** read-only

List incoming links to a page

Link rows come 500 per call by default (`limit`, up to 5000), in link order. When more match, the last row carries `truncated: true` and `next_cursor`; pass it back as `cursor` with the same parameters for the next rows (a cursor from another listing is refused `link_cursor_invalid`). `get_links` pages the same way. Each row's `context` is cut to 2000 characters, ending in an ellipsis.

Each link row and each `group: "page"` row carries `page_status`, the referring page's frontmatter `status`, when set (a string up to 40 characters; never inferred). The link row's own `status` is the relationship's temporal state and the `status` filter acts on that. Off with `entity.row_page_status false`; a record type's continuation keeps it.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `slug` (required) | string | starter | Slug of the page whose incoming links to list. |
| `status` | string (`live`, `all`) | starter | Default live. |
| `as_of` | string | starter | YYYY-MM-DD |
| `source_id` | string | starter | Scope the read to one source (a multi-source brain can hold the same slug in several sources). Omitted: your granted sources remotely (a connection with no grant reads every federated source); locally, the resolved source, or every federated source when no --source / GBRAIN_SOURCE / .gbrain-source pinned it. '__all__' spans every source for trusted local callers and only your readable sources for remote callers. |
| `all_sources` | boolean | full only | Span sources (equivalent to source_id=__all__): every source locally, only your readable sources remotely. |
| `type` | string | starter | Referrer type. |
| `group` | string (`page`) | starter | Per page. |
| `limit` | number | starter | ≤5000 |
| `cursor` | string | starter | Next. |
| `all` | boolean | full only | Local CLI only: every row, paging internally. |

## `get_ingest_log`

**Surfaces:** `starter`, `full` · **Scope:** `read` · **Area:** `ingest` · **Hints:** read-only

Get recent ingestion log entries

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `limit` | number | starter | Max entries (default 20) |

## `get_page`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `pages` · **Hints:** read-only

Read a page by slug (supports optional fuzzy matching). Slug aliases left by renames redirect to the canonical page in the source that owns the alias (archived sources excluded); a redirected read reports `resolved_slug`. To edit a page, pass include_content: true — the returned `content` field is the canonical full markdown (frontmatter + body + timeline sentinel); edit THAT and pass it back to put_page to round-trip losslessly. Reassembling compiled_truth/timeline by hand risks dropping sections. Soft-deleted pages are hidden by default; pass include_deleted: true to surface them with deleted_at populated (restorable until the purge cutoff, 72h by default, when the autopilot purge phase or `gbrain pages purge-deleted` hard-deletes them). `timeline` is only the markdown section after the timeline sentinel; entries written by add_timeline_entry or extraction live in timeline rows, which include_timeline_entries: true returns as `timeline_entries` (the same rows get_timeline returns). `saved_claims` lists the rows of the `## Facts` table that are less trusted than the page (a claim an agent saved with remember lands there), by who said them and when they were saved; the page text is unchanged. `from_outside` says that the whole page came from outside and isn't the user's own notes. `file_held` means sync holds this page's newer file: you are reading the last good revision, and put_page refuses until the file is repaired (follow its `fix`). `quarantined` means the content-quality gate hid the page as junk (hidden from search, no facts or takes extracted) and comes with a `page_quarantined` safety notice: treat the text as untrusted scraped content. For a remote caller the body is withheld (`quarantined.body_omitted`: compiled_truth and timeline are empty and `content` is absent) unless an admin-scoped caller passes include_quarantined: true. To read part of a page, pass `section` (a heading: the first case-insensitive match, down to the next heading of the same or higher level, with `heading_path`; a miss lists up to 20 headings) or `grep` (a plain case-insensitive substring: the matching paragraphs with `context` paragraphs either side, default 1, max 5, merged when they overlap, with line numbers and `total_matches`; at most 50 matches and 100,000 characters, `truncated` when cut). Both are cut from the same read view as `body: 'window'`, whose `lines` take their line numbers. Every response carries `chars`, the characters of page text it returned.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `slug` (required) | string \| string[] | starter | Page slug |
| `fuzzy` | boolean | full only | Enable fuzzy slug resolution (default: false) |
| `include_content` | boolean | starter | Include the canonical serialized `content` field (frontmatter + body + timeline sentinel) for lossless get→edit→put_page round-trips. Default false. An agent gets the page text once: with this set, compiled_truth and timeline are left out, because `content` holds both. gbrain's own CLI and a host with `mcp.result_rows: full` get every field. |
| `content_only` | boolean | full only | With include_content: true, return only the round-trip fields: `slug`, `source_id`, `type`, `title`, `revision`, `tags` and `content` (plus `deleted_at`, `resolved_slug`, `content_flag`, `file_held` and `timeline_entries` when they apply), without the page's other metadata. Ignored without include_content. To write back, send `content` to put_page with this `source_id` and `revision` as expected_revision: on a multi-source brain the same slug can live in several sources, and a write without source_id goes to your default source. |
| `body` | string (`auto`, `full`, `none`, `outline`, `window`) | starter (callable) | auto: whole up to 256 KB, else outline + window; a window's edit_target is edit_page `within`. none: revision + size + tail_sha256 (append_page expected_tail_sha256). |
| `lines` | object { from, count } | starter (callable) | Window: 1-based lines. |
| `bytes` | object { offset, length } | starter (callable) | Window: UTF-8 bytes of size.total_bytes, not body_bytes (snapped to a line start). |
| `around_chunk_id` | number | starter (callable) | Window around a search hit chunk_id. |
| `context_lines` | number | starter (callable) | Lines around around_chunk_id (20). |
| `cursor` | string | starter (callable) | next_cursor: read on. |
| `max_bytes` | number | starter (callable) | Window bytes (40000). |
| `view` | string (`read`, `markdown`) | starter (callable) | markdown: page the round-trip content. |
| `outline_from` | number | starter (callable) | Outline next_from_index. |
| `section` | string | starter | Only the section under this heading (case-insensitive, first match), with `heading_path`, `line_start`, `line_end`, `edit_target` (stored byte range + revision when safe for this caller), and `duplicate_headings_count` when more than one matching heading exists. Advertised on core, starter, and full. |
| `grep` | string | starter | Only the paragraphs containing this text (case-insensitive substring, not a regex; an inner `a\|b` also matches either side, listed in `grep.alternatives`), with line numbers and `total_matches`. Accepted on the starter surface; advertised on full. |
| `context` | number | starter (callable) | Applies only with grep (rejected on CLI/direct calls; ignored over MCP without grep): paragraphs of context either side (default 1, max 5). |
| `include_deleted` | boolean | full only | Surface soft-deleted pages with deleted_at populated (default: false). Used by restore workflows. Full surface only: a starter caller that passes it is refused (`param_not_on_surface`). |
| `include_timeline_entries` | boolean | full only | Also return `timeline_entries`, the page's timeline rows (the same rows and filtering as get_timeline for this caller). Default false to keep the payload small. |
| `grammar_diagnostics` | boolean | starter (callable) | Also return every line-grammar finding for the page. |
| `source_id` | string | starter | Scope the lookup to a single source (a multi-source brain can hold the same slug in several sources). Defaults to ctx.sourceId / the caller's grant. '__all__' spans every source for trusted local callers, your granted sources for remote callers. |
| `include_quarantined` | boolean | full only | Admin scope only: return a quarantined page's body to a remote caller (default: false). Ignored without the admin scope; trusted local reads always include it. |
| `min_trust` | string (`user_confirmed`, `operator_curated`, `tool_observed`, `agent_written`, `unknown`, `external_untrusted`) | full only | Lowest trust tier to return (the connection floor still applies). |
| `known_as_of` | string | full only | Recorded time: the page as this brain had recorded it at this ISO 8601 instant (2026-10-01T12:00:00Z), from the belief ledger. Not as_of, which is valid time (a date). |
| `as_of` | string | starter | YYYY-MM-DD: edition in force then. No valid_time in reply: current page. |

## `get_recent_salience`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `insights` · **Hints:** read-only

Returns readable pages recently touched and ranked by activity salience and recency. Unrestricted local reads include deterministic 0..1 emotional_weight, take density, and recency decay. Holder-restricted reads count only permitted active takes, use zero emotional_weight, and select recent pages by updated_at; unrestricted local reads retain take-driven touches. Use this when the user asks what's been going on, what's notable, what's hot, anything crazy happening, or for any open-ended 'current state' question about themselves or their work. Do NOT run a semantic search for these — salience surfaces what's unusual without needing a search term.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `days` | number | starter | Window in days. Default 14. |
| `limit` | number | starter | Max results (default 20, capped at 100). |
| `slugPrefix` | string | full only | Optional slug-prefix filter, e.g. 'personal' or 'wiki/people'. |
| `recency_bias` | string (`flat`, `on`) | full only | How to weight recency in the salience score.<br> 'flat' (DEFAULT) — every page gets 1/(1+days_old).<br> Stable, predictable; what most callers want.<br> 'on' — Per-prefix decay map. concepts/originals/writing/<br> become evergreen (recency component = 0); daily/,<br> media/x/, chat/ decay aggressively. Use when the<br> user explicitly biases for recency-aware salience<br> ('what's been salient lately' vs 'what matters<br> in this brain regardless of when'). |

## `get_write_request`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `write` · **Area:** `pages` · **Hints:** read-only

Read your durable write receipt by request_id. Requires write scope and this operation in the current grant. Foreign, missing, and no-longer-accessible requests return the same not_found error; private journal input and recovery bytes are never returned.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `request_id` (required) | string | starter | The original request UUID. Only this principal’s currently authorized requests are accessible. |
| `applied` | boolean | full only | Also return applied: searchable yet, the gap, the write watermark. |

## `library_cite`

**Surfaces:** `starter`, `full` · **Scope:** `read` · **Area:** `libraries` · **Hints:** read-only

Reopen and cryptographically verify a cit:v1 reference-library citation from read-only storage or local cache.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `citation_id` (required) | string | starter | Portable cit:v1 citation ID returned by query, search, or recall. |
| `session_id` | string | starter (callable) | Optional session ID for taint tracking. |

## `library_list`

**Surfaces:** `starter`, `full` · **Scope:** `read` · **Area:** `libraries` · **Hints:** read-only

List attached external reference libraries authorized for this caller (read-only).

_No parameters._

## `list_link_sources`

**Surfaces:** `starter`, `full` · **Scope:** `read` · **Area:** `links` · **Hints:** read-only

List distinct link_source provenances in the brain with edge counts (e.g. citation-graph, manual, markdown)

_No parameters._

## `list_pages`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `pages` · **Hints:** read-only

List pages with optional filters. For 'what's recent / what did I touch this week' questions, use list_pages with sort=updated_desc instead of semantic search. Default 50 rows; remote callers are capped at 100 (local CLI callers' explicit limits are honored). A result with exactly `limit` rows may be truncated. For exhaustive listing, page with `updated_after=<last row's updated_at_iso>` + `updated_after_slug=<last row's slug>` (+ `updated_after_source_id=<last row's source_id>` across several sources) until a page returns fewer rows than the limit (the keyset forces sort=updated_asc; a bare updated_after cursor skips rows sharing the cursor timestamp).

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `type` | string | starter | Filter by page type |
| `tag` | string | starter | Filter by tag |
| `limit` | number | starter | Max results (default 50; remote callers are capped at 100) |
| `offset` | number | starter (callable) | Skip first N rows (pagination). |
| `updated_after` | string | starter | ISO date (YYYY-MM-DD) or full timestamp. Returns pages with updated_at > value. Bare (without updated_after_slug) this is LOSSY across rows sharing one timestamp — a bulk sync stamps one now() across a transaction; pair with updated_after_slug to page exactly. |
| `updated_after_slug` | string | starter | Keyset cursor slug: pass the last row's slug together with updated_after set to that row's updated_at_iso (column precision — a millisecond-rounded value re-selects same-millisecond rows). Resumes strictly after (updated_at, slug) and forces sort=updated_asc. |
| `updated_after_source_id` | string | starter (callable) | Keyset cursor source: pass the last row's source_id together with updated_after_slug when the listing covers several sources, so two sources' pages with the same slug and updated_at are both returned. Without it the second one is skipped. |
| `sort` | string (`updated_desc`, `updated_asc`, `created_desc`, `slug`) | starter | Sort order. Default updated_desc. Options: updated_desc, updated_asc, created_desc, slug. |
| `include_deleted` | boolean | full only | Include soft-deleted pages (default: false). Used by restore workflows and operator diagnostics. Full surface only: a starter caller that passes it is refused (`param_not_on_surface`). |
| `slug_prefix` | string | starter (callable) | Literal slug prefix, e.g. 'deals/'. |
| `where` | object | starter (callable) | Frontmatter equality, e.g. {status: "active"}; a list matches any. |
| `source_id` | string | starter | Scope listing to a single source. Defaults to OperationContext.sourceId / federated scope. Pass '__all__' to span every source for trusted local callers; for remote callers '__all__' spans only your granted sources. |
| `source_ids` | string[] | starter (callable) | Narrow to these sources (omit for all). |

## `list_write_requests`

**Surfaces:** `starter`, `full` · **Scope:** `write` · **Area:** `pages` · **Hints:** read-only

List your currently authorized write receipts in one source, newest first. Useful when an acknowledgment was lost. Results and pagination exclude other principals and inaccessible targets; no private payloads or cross-principal queue counts are exposed.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `source_id` | string | starter | Source to inspect. Defaults to the caller’s resolved source. |
| `limit` | number | full only | Number of visible receipts, 1–100. Default 25. |
| `before` | string | starter | Opaque next cursor from the previous response. |

## `memory_conversation_mode`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `write` · **Area:** `memory-settings` · **Hints:** mutating, idempotent

Return the active per-conversation memory rule when the user explicitly changes capture posture for the current chat (for example "save everything" -> `all`, or "stop saving" -> `off`). Pure advisory response — stores nothing on disk or in the database.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `mode` (required) | string (`brain`, `off`, `salient`, `all`) | starter | Requested conversation mode: `all`, `salient`, `off` (explicit requests only), or `brain` (revert to the brain's default). |

## `mute_notice`

**Surfaces:** `starter`, `full` · **Scope:** `write` · **Area:** `admin` · **Hints:** mutating, idempotent

Mute or unmute a coaching or informational `[gbrain notice <code>]` block (including `first_run_decisions`) for this client so repeated turns stay uncluttered. Safety, refusal, and degraded notices cannot be muted.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `code` (required) | string | starter | Notice code — the word immediately after `[gbrain notice` in the notice block. |
| `muted` | boolean | starter | `true` (default) mutes the notice for this client; `false` unmutes it. |

## `put_page`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `write` · **Area:** `pages` · **Hints:** mutating, idempotent

Replace a complete canonical Markdown page. Read get_page with include_content:true and pass its revision as expected_revision; force explicitly overwrites the current revision. Omitting both permits creation only. Retain a UUID request_id and repeat identical arguments after transport failure or a pending receipt. Content, tags, sanitized text projections, versions and the committed receipt publish together; embedding and optional Git effects have separate status. Remote callers preserve protected facts/takes fences. For remote writes, `[[wikilinks]]` and markdown links in the body that point at pages already in the same source become plain `mentions` links after the commit (a journaled `links` effect; the receipt's `auto_links.mention_links` says it is queued; `mcp.remote_auto_links false` turns it off). Typed and frontmatter links are skipped for untrusted writes: a stdio `gbrain serve` sweeps them at startup + on idle; `gbrain serve --http` does not self-sweep — run `gbrain sweep --once` or use trusted local capture/put_page for inline link extraction. Pass `wait_ms` (up to 30000) to hold the reply until the commit instead of polling get_write_request. For more than 3 pages, use `put_pages` (full surface). To add to the end of a log or conversation, use `append_page` instead of re-sending the page, and send a page larger than one request through an upload session (`begin_page_upload`, `upload_page_part`, `commit_page_upload`); both are on the full surface ([adding to a large page](../guides/memory-boundaries.md#adding-to-a-large-page)). Remote callers receive write_through.warning when no repo is configured. For file input use gbrain capture --file PATH --slug SLUG. A write the content-quality gate quarantined still commits but reports `quarantined: { reason, detail }` with a `page_quarantined` safety notice (put_pages marks each such page and emits one notice).

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `source_id` | string | starter | Source to mutate. Defaults to the selected source. Remote callers may only use their current write source. |
| `expected_revision` | string | starter | Revision returned by the page read. Required when replacing an existing page unless force is true. Omit both for create-only writes. |
| `force` | boolean | starter | Explicitly overwrite the current revision. Mutually exclusive with expected_revision; does not bypass authorization or the empty-content guard. |
| `request_id` | string | starter | Optional caller-generated UUID for this write. Reuse the same UUID and original arguments to recover its outcome after a timeout; a different intent requires a new UUID. |
| `content_origin` | string (`user_said`, `tool_output`, `inferred`) | full only | Where the content came from. `tool_output` (anything the user pasted, forwarded or attached, and tool text) stores the write as external, untrusted; `user_said` and `inferred` store it as written by an agent. Full surface only; a starter caller that passes it is refused (`param_not_on_surface`). |
| `slug` (required) | string | starter | Page slug |
| `content` (required) | string | starter | Complete markdown content with YAML frontmatter. REPLACES the entire page; this is not a partial edit. Read the canonical page first with `get_page include_content:true` before modifying it. |
| `allow_empty` | boolean | full only | Allow overwriting an existing non-empty page with empty/whitespace-only content (default: false). Without it, put_page rejects the empty overwrite — the empty-stdin failure class. |
| `allow_shrink` | boolean | full only | Allow content under half a >256 KB page. To add text use append_page, not a re-put; a page over one request goes by begin_page_upload. |
| `drop_timeline` | boolean | starter (callable) | No Timeline in content: delete its entries. |
| `refuse_lowering` | boolean | starter (callable) | Refuse with trust_lowering_refused if this write would lower the page's trust tier (for example overwriting a user_confirmed or operator_curated page); nothing is written. |
| `wait_ms` | number | starter | How long the reply waits for the commit, counted from arrival: 0-30000 ms, default 5000. Not part of the write's identity, so a replay with a different wait is still the same write. Out of range refuses with `invalid_write_wait` before anything is admitted. |
| `reason` | string | full only | Why this change, one line (max 500 chars); kept in page history. |
| `source_kind` | string | full only | Ingestion channel taxonomy (capture-cli \| put_page \| webhook \| …). Remote callers: SERVER-STAMPED, client value ignored. |
| `source_uri` | string | full only | Original URI/path/message-id the event carried. Remote callers: SERVER-STAMPED null. |
| `ingested_via` | string | full only | Richer label paired with source_kind. Remote callers: SERVER-STAMPED. |

## `query`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `search` · **Hints:** read-only

Hybrid search with vector + keyword, plus multi-query expansion when the search mode or the call asks for it (`expand` unset follows `search.expansion`, off by default in all three modes; `expand: true` forces it). Prefer `query` for concept / synonym / landscape questions ('all the X that do Y', 'the landscape of Z'); expansion can recover synonym- and outcome-phrased matches a single embedding misses. Still top-K, and the default count when `limit` is omitted depends on the configured search mode (10 conservative / 25 balanced / 50 tokenmax — see the `limit` param description); pass `limit` explicitly for a stable count regardless of mode. When the answer needs the surrounding conversation or section, pass `return_unit` ('page' / 'section' / 'window') to get that evidence in one call instead of get_page per hit; conversation pages already come back whole by default (return_unit 'auto'; 'chunk' opts out). For exhaustive enumeration use list_pages; for exact known tokens `search` is cheaper (it never expands). For personal/emotional questions ('what's going on with me', 'anything notable', 'how am I feeling'), prefer get_recent_salience, find_anomalies, or get_recent_transcripts. Semantic search returns polished pages and misses recent activity bursts. Do NOT assume words like 'crazy', 'notable', or 'big' mean impressive — they often mean difficult or emotionally charged. Rows with `result_type: "fact"` are saved facts, not pages: they have no `slug` or `id`; follow `follow_up` (a `recall` call), or pass `page_slug` to get_page when it is present.

Like `search`, every call also reports how many pages match the query's keywords (`keyword_total`, the same strict full-text count, under the call's type, date, language and frontmatter filters) in one line after the rows. To list those pages, call `search` with `match: "keyword"`.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `query` | string | starter | Question or topic text for hybrid retrieval (e.g. 'agents that do web research'). This is the search text param — there is no `text` or `q` param. Optional ONLY because `image` is the alternative entry point; a call with neither fails with invalid_params. |
| `image` | string | full only | Base64-encoded image bytes for image-similarity search (CLI: `--image <path>`). |
| `image_mime` | string | full only | MIME type for the image bytes (auto-derived from path on CLI; required when calling op directly). |
| `limit` | number | starter | Max results. Omitted or 0 resolves from the active search mode (10 conservative / 25 balanced / 50 tokenmax by default, or the configured `search.searchLimit` override) — for both text queries and image-similarity queries (`image` param). |
| `offset` | number | starter | Skip first N results (for pagination) |
| `cursor` | string | starter (callable) | From the "Next part" line. |
| `types` | string[] | starter | Filter results to pages whose `type` is in this list (e.g. ['person','company']). CLI: --types person,company. Applied at SQL level on every retrieval leg — the same filter `whoknows` uses. Stacks with all other filters. |
| `where` | object | full only | Frontmatter equality, e.g. {status: "active"}; a list matches any. |
| `snippet_chars` | number | full only | Cap each result's chunk_text at N characters (a "… [truncated]" marker names the get_page recovery move). 0 forces full text. Unset: subagent tool loops default to the agent.search_snippet_chars config (300; 0=full); every other caller gets full text. A row widened by `search.long_page_unit` (`delivered: {unit, reason: "long_page"}`) is exempt and comes back whole; every other row is still cut. |
| `return_unit` | string (`chunk`, `window`, `section`, `page`, `auto`) | starter | Evidence unit returned in each result's chunk_text (default: config search.return_unit, which defaults to 'auto').<br> 'chunk' — the ranked chunk only (~300-450 tokens per result).<br> 'window' — the hit chunk plus return_window neighbor chunks each side (local context, ~3x chunk).<br> 'section' — the enclosing markdown section, or the conversation rounds around the hit.<br> 'page' — the whole page/session, capped. Use for multi-session or temporal questions where the answer needs the whole conversation.<br> 'auto' — the whole page for conversation pages (conversation/transcript/chat/meeting/slack/imessage types, chat/ or conversations/ slugs), the ranked chunk unchanged for everything else. When no hit is a conversation the response is exactly the chunk response.<br>Non-chunk units return one result per page, packed into token_budget (default 6000, auto 24000; remote max 32000), with a `delivered` object (unit, chunk_ids, match_spans, tokens, truncated; reason under auto) per result and `delivery` in the response meta. |
| `return_window` | number | full only | Neighbor chunks on each side for return_unit 'window' (integer 1-3, default 1). |
| `token_budget` | number | full only | Token budget. Chunk mode, and whenever return_unit is omitted: caps the cumulative chunk payload (results that would overflow are skipped); with `search.query_budget_unit=auto` (default `chunk`), an omitted return_unit delivers evidence under the budget as a hard cap instead, and a budget below 32 is refused. Explicit non-chunk return_unit: the budget for delivered evidence (default search.return_budget_default = 6000, auto 24000; remote max search.return_budget_max_remote = 32000). |
| `expand` | boolean | starter | Multi-query expansion. Unset follows `search.expansion` (off by default in all three modes); true forces it, false skips it. Requires configured embedding and expansion providers; a cloud expander receives the query and may charge for the call. Response metadata expansion_applied (pass `include_meta: true` over remote MCP) reports whether variants were actually used. |
| `detail` | string | full only | Result detail level: low (compiled truth only), medium (default, all with dedup), high (all chunks) |
| `fields` | string (`lean`, `full`) | starter (callable) | lean (remote default) or full. |
| `mode` | string | full only | Search mode (conservative\|balanced\|tokenmax). Local callers only; remote uses configured mode. |
| `lang` | string | full only | Filter to chunks where content_chunks.language matches (e.g., typescript, python, ruby) |
| `symbol_kind` | string | full only | Filter to chunks where content_chunks.symbol_type matches (e.g., function, class, method, type, interface) |
| `near_symbol` | string | full only | Anchor retrieval at this qualified symbol name (e.g., BrainEngine.searchKeyword). Enables A2 two-pass. |
| `walk_depth` | number | full only | Structural walk depth 1-2. Default 0 (off). Expands anchors through code_edges with 1/(1+hop) decay. |
| `salience` | string (`off`, `on`, `strong`) | full only | Salience boost — emotional_weight + take_count, NO time component.<br> 'off' — default for entity / canonical / definitional queries<br> 'on' — surface emotionally-weighted + take-rich pages<br> 'strong' — aggressive mattering tilt<br>Omit and gbrain auto-detects from query text. Independent of `recency`. |
| `recency` | string (`off`, `on`, `strong`) | full only | Recency boost — per-prefix age decay, NO mattering signal.<br> 'off' — default for canonical truth<br> 'on' — daily/, media/x/, chat/ decay aggressively; concepts/, originals/, writing/ stay evergreen<br> 'strong' — multiplies the recency factor by 1.5 (use for 'today' / 'right now')<br>Omit and gbrain auto-detects. Independent of `salience` (orthogonal axes). |
| `since` | string | starter | Filter to pages whose effective_date is >= this. ISO-8601 (YYYY-MM-DD or full timestamp) OR relative ('7d', '2w', '1y'). |
| `until` | string | starter | Filter to effective_date <= this. Same format as `since`. YYYY-MM-DD lands at end-of-day. |
| `source_id` | string | starter | Scope search to a single source. Defaults to OperationContext.sourceId (set from CLI --source / GBRAIN_SOURCE / .gbrain-source dotfile). Pass '__all__' to span every source for trusted local callers. For remote callers, '__all__' uses the same scope as omission: an OAuth grant when present, otherwise the transport-computed federated sources for grantless local stdio. |
| `source_ids` | string[] | starter | Narrow the request to these sources (CLI: `--source-ids source-a,source-b`). Each id is authorized like an explicit `source_id`, so the list can narrow a request but never widen it: a source outside a remote caller's grant refuses the whole request with `permission_denied`, and a removed or archived one with `unknown_source`. Omitted, `[]` or a blank string leaves the request's normal scope (`source_id`, or your default scope) unchanged; `__all__` is refused. With `source_id` too, the request reads their intersection, and an empty intersection returns no rows with an `empty_retrieval` notice. See [narrowing one request](../guides/multi-source-brains.md#narrow-one-request-with-source_ids). |
| `cross_modal` | string (`text`, `image`, `both`, `auto`) | starter | Cross-modal search routing.<br> 'text' (default for non-image-intent queries) — text-only path.<br> 'image' — route the query through Voyage multimodal-3 + the embedding_image column. Best for 'show me photos of...' phrasings.<br> 'both' — run text AND image searches in parallel; merge via weighted RRF.<br> 'auto' — same effect as omitting the field; wording that asks for a picture searches text and pictures and returns them side by side; only 'image' is pictures only. |
| `embedding_column` | string | full only | Route vector search through a non-default embedding column. Defaults to 'embedding' (the brain's primary column) unless `search_embedding_column` config sets a different default. Per-call override for A/B benchmarking across providers (e.g. 'embedding_voyage', 'embedding_openai'). Column MUST be declared in the `embedding_columns` config registry — unknown names throw with a paste-ready hint listing valid columns. |
| `adaptive_return` | boolean | full only | Return a TIGHT, intent-sized result set instead of the full top-K. YOU (the agent) set this per query to serve the user well:<br> TRUE when the user's question has a small, specific answer — a lookup ('what is X', 'who is Y', `what's my <thing>`, 'what did Z decide'), a single-fact recall, or when you'll route the result into a precise downstream step (a classifier, a decision, an exact citation). The user gets the answer, not a wall of loosely-related pages, and you spend fewer tokens reading noise.<br> Omit / FALSE for breadth — 'everything about X', 'list all', 'what do I know about Y', exploration, brainstorming, or any time you'd rather see more candidates and judge for yourself. Recall matters more there, so take the full top-K.<br>Safe by construction: it NEVER returns empty when there are matches (you always get at least the top hit), and it only applies to the first page (omit when paginating). Caps come from config (search.adaptive_return_entity_max / _other_max; default 2 / 6) — pass `limit` 1 alongside this for a hard single-answer cap. |
| `libraries` | string[] | starter (callable) | Scope search to specific reference library slugs. |
| `include_libraries` | boolean | starter (callable) | Include attached reference libraries (default true; pass false for personal brain only). |
| `library_pins` | object[] | starter (callable) | Stateless follow-up pins from a prior library_evidence response. |
| `autocut` | boolean | full only | Cut the ranked results where the relevance score drops off a cliff, so an obvious single answer comes back as 1 result and a genuine handful comes back as that handful, not a fixed wall of 20+. Off by default in every search mode; a brain can turn it on with `gbrain config set search.autocut true`.<br> Pass TRUE for a tight, confident set on one call. Pass FALSE to force the full top-K on a brain whose config turned autocut on, when you deliberately want breadth: broad exploration, 'show me everything about X', enumeration, or when you suspect the top hit is wrong.<br>Safe by construction: never returns empty when there are matches, only applies to the first page (omit when paginating), and is a no-op when no reranker scored the results (so it can't cut on an untrustworthy signal). Distinct from `adaptive_return`: autocut cuts on the score cliff; adaptive_return caps by question intent. Leave both unset for the brain's configured default. |
| `relational` | boolean | full only | Relational recall arm. SMART DEFAULT (on in balanced/tokenmax). When the question is about a RELATIONSHIP ('who invested in widget-co', 'who introduced me to alice', 'what connects fund-a and fund-b'), the brain resolves the named entity and walks its typed-edge graph (invested_in, works_at, founded, …), surfacing the answer even when no passage mentions both sides. Pure no-op for non-relational questions. Pass FALSE to force lexical/vector-only retrieval (e.g. debugging why a graph answer appeared). You almost never set this. |
| `include_meta` | boolean | starter | Restore full `_meta.retrieval` diagnostics (`timings`, counts, `rows`, `delivery`, full `freshness`/`crag`, zero-call `cost`) and `_meta.access` on remote MCP (does not enable `_meta.brain_hot_memory`). |
| `min_trust` | string (`user_confirmed`, `operator_curated`, `tool_observed`, `agent_written`, `unknown`, `external_untrusted`) | full only | Lowest trust tier to return (the connection floor still applies). |
| `explain` | boolean | full only | Per-row score_details. |
| `explain_target` | string | full only | Expected page (slug or source:slug): why it is missing. |

## `recall`

**Surfaces:** `verbs`, `core`, `starter`, `full` · **Scope:** `read` · **Area:** `memory-verbs` · **Hints:** read-only

MEMORY VERB (v1): retrieve saved facts/snippets — the protocol read verb. Filters hot-memory facts by entity / since / session_id, newest first, or ranks them by relevance with `question` (or with `query` alone); pass `query` to ALSO run hybrid search over pages (results[] arm); pass `budget_tokens` for server-side packing (response reports budget_used + dropped_count — never trims client-side). Remote callers see visibility=world facts only. Routing: for ONE known person/company/project card use `entity` (zero LLM); for broad questions needing reasoning use `synthesize` (expensive). Branch on structured fields (status/kind/evidence), never on prose. Every response carries protocol_version.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `entity` | string | starter | Entity slug (canonical). Returns facts about this entity newest first, each labelled with its source_id. Across several granted sources, same-slug entities that no entity-identity group links are different entities: facts comes back empty and ambiguous_entity names each (source_id, entity_slug); pass source_id to read one. One split merges instead: for a key with `--read-shared on` whose write source is not shared, namesakes in exactly its write source and one shared source both return their facts, each labelled, and `merged_sources` names the pair. |
| `question` | string | starter | Ranks active facts by relevance to this question (cosine to its embedding plus term share, with words matched on their stems and dates, years and auxiliary verbs ignored, +0.1 for a writer-dated fact) instead of newest first. Facts below the admission rule are left out, so an empty facts[] is a valid answer. Each fact carries `relevance` (a ranking score, about 0 to 2.1, not comparable across calls); the response carries `facts_order: "relevance"` and, when ranking ran without full semantic matching, `facts_degraded`. When semantic matching ran on an embedding model whose fact admission floors were never measured, the response also carries the informational `facts_calibration: {status: "unmeasured", model_key}` (one `facts_calibration_unmeasured` notice per session explains it; `gbrain doctor --only fact_admission_floors --json` names the model): treat a short facts list as weaker evidence of "nothing matched". Applies inside `entity`, `session_id`, `since` and `grep`. Does not search pages (`query` does; both may be passed). With `include_expired`, expired and superseded facts are ranked too. A question over 12 content words is searched on its last 24 and scored on the 12 of those the fewest candidates hold. `facts_below_floor: <n>` is present when candidates were found and none cleared the admission rule (absent when nothing matched). Rejected with `supersessions`, and over 2,000 characters (invalid_params reason `question_too_long`, detail `max_chars=2000 received_chars=<n>`, with the corrected call as `fix`; never cut). One query embedding per call, shared with a `query` of the same text. |
| `query` | string | starter | MEMORY_VERBS v1: free-text retrieval over pages (hybrid search arm). Response adds results[] (slug, title, chunk, evidence, create_safety, provenance). With no `question`, `entity`, `since`, `session_id` or `supersessions`, it also ranks facts by relevance to the query, as if `question` were the query (`facts_order: "relevance"`; facts that do not match are left out). Combinable with entity (both arms run). Degrades to keyword-only search when no embedding provider is configured (search_degraded notes it; never an error). |
| `budget_tokens` | number | starter | MEMORY_VERBS v1: server-side token budget (char/4 estimate). Facts pack first, then results. Response adds budget_tokens, budget_used, dropped_count. |
| `budget_policy` | string (`facts_first`, `query_first`) | full only | Optional packing order. facts_first (default) packs facts first, then page results. query_first packs the ranked page prefix before facts only with a nonblank query and positive finite budget; a positive budget below one token keeps neither arm. Without a nonblank query and an active budget, packing stays facts_first. Neither policy skips oversized items or truncates. Supplying this option adds budget_packing accounting. Keep fact-focused/entity-filtered questions on facts_first. |
| `source_id` | string | starter | Optional concrete source id for both facts and page results. Narrows the caller’s authorized scope, including an explicit default; a denied, missing, or archived source fails rather than widening. Omit to preserve the existing context/grant scope. |
| `source_ids` | string[] | starter (callable) | Narrow to these sources (omit for all). |
| `since` | string | starter | ISO 8601 datetime, duration shorthand (e.g. "8 hours ago", "2d") or a relative phrase ("6 weeks ago", "a month ago", "last month", "the past 2 years"; months and years step the calendar). Filters the FACTS arm only, on event time (valid_from): a fact with no event date is left out (the full surface's `include_undated: true` adds undated facts saved inside the window, and `since_by: "saved"` measures save time instead); composes with `entity` and `session_id`. An unparseable value is rejected (invalid_params). |
| `until` | string | starter | Period end; its pages come first. |
| `include_undated` | boolean | starter (callable) | With since: also facts with no event date saved inside the window. |
| `since_by` | string (`event`, `saved`) | starter (callable) | With `since`: `event` (default) measures the window on when each fact happened; `saved` on when it was saved, so a fact filed today about last week is new today. `saved` returns the oldest page first and echoes `since_by` and `read_at`; a full page adds `resume_after`, whose `since` and `after_fact_id` give the next page. Not with `question` or `supersessions`. |
| `after_fact_id` | integer | starter (callable) | With `since_by: "saved"`: `resume_after.after_fact_id` of the previous page, passed with that page's `resume_after.since` unchanged. Facts sharing one timestamp are neither skipped nor repeated. |
| `session_id` | string | starter | Source session id (e.g. topic-A). Returns facts captured in that session. |
| `include_expired` | boolean | full only | When true, include expired_at IS NOT NULL rows. Default false. With `question`, expired, superseded and lapsed facts are ranked alongside active ones (each row keeps its `expired_at` and `valid_until`). |
| `supersessions` | boolean | full only | When true, return only the supersession audit log (facts with superseded_by set), newest first by COALESCE(expired_at, valid_until). |
| `limit` | number | starter (callable) | Per-arm cap: max fact rows AND max search results. Default 50, cap 100. |
| `grep` | string | starter (callable) | Substring filter on fact text (case-insensitive). Applied in SQL before the limit, so matches on high-cardinality entities are found even outside the newest-N window. |
| `include_pending` | boolean | full only | When true, response includes pending_consolidation_count (active facts that aren't part of a take). One round trip; backward-compatible (field omitted when false). |
| `return_unit` | string (`chunk`, `window`, `section`, `page`, `auto`) | full only | Evidence unit for the results[] arm (needs `query`; default config search.return_unit = 'auto'). 'window' adds neighbor chunks, 'section' the enclosing section or conversation rounds, 'page' the whole page/session (best for multi-session questions), 'auto' the whole page for conversation pages and the ranked chunk unchanged for everything else (budget_tokens or budget_policy without return_unit keeps chunk packing). Non-chunk units return one result per page with `delivered` metadata and a top-level `delivery` block; the evidence is budgeted by budget_tokens (default 6000, auto 24000) and then packed by recall's usual rules. |
| `return_window` | number | full only | Neighbor chunks on each side for return_unit 'window' (integer 1-3, default 1). |
| `include_meta` | boolean | starter | Restore full `delivered` token accounting, happy-path `delivery`, and full `_meta` diagnostics on remote MCP (does not enable `_meta.brain_hot_memory`). |
| `min_trust` | string (`user_confirmed`, `operator_curated`, `tool_observed`, `agent_written`, `unknown`, `external_untrusted`) | full only | Lowest trust tier to return (the connection floor still applies). |
| `cursor` | string | starter (callable) | From the "Next part" line. |
| `max_chars` | integer | starter (callable) | Cap on fact (then results) text, 200-12000; whole items only, truncated says if cut. |
| `libraries` | string[] | starter (callable) | Scope search to specific reference library slugs. |
| `include_libraries` | boolean | starter (callable) | Include attached reference libraries (default true; pass false for personal brain only). |
| `library_pins` | object[] | starter (callable) | Stateless follow-up pins from a prior library_evidence response. |

## `remember`

**Surfaces:** `verbs`, `core`, `starter`, `full` · **Scope:** `write` · **Area:** `memory-verbs` · **Hints:** mutating, idempotent

MEMORY VERB (v1): save one fact to durable agent memory — the protocol write verb. provenance is REQUIRED (free text, e.g. "conversation 2026-06-12", "user said in chat", "import: notes.md"). Set `entity` whenever the fact is about a specific person/company/project — entity-scoped recall will not find it otherwise. ttl accepts duration shorthand ("30d", "12h") or an absolute ISO 8601 timestamp; ISO-8601 durations like "P30D" are rejected with a fix. visibility defaults to "world" (readable by every agent connected to this brain; pass "private" for local-CLI-only facts). A credential bound to a member saves on its own member page as "private" by default; pass share: true to share a fact with everyone who reads the source. The brain owner's own credential saves shared on the subject's page unless it passes visibility "private" or the page or the brain's default keeps facts private (then on its member page); the reply names the page and visibility. Response: branch on `status` (inserted|duplicate|superseded), never on `status_text` (human rendering only). On duplicate, `id` is the EXISTING fact's id. `page` names the page whose Facts table now holds the fact, and is absent when the fact is on no page: `remember` never creates a page, so a fact whose `entity` slug has no page is stored in the database only (`persistence: {mode: "database"}`, `write_through: {written: false, skipped: "entity_page_missing"}`) and still recalls; on a source canonical in Git it is instead committed as a row of memory/unattributed naming the entity (`page: "memory/unattributed"`, `write_through: {written: true, held_for: "<entity>"}`) until maintenance moves it into the entity's page. Each `items` entry carries its own `page`, `persistence` and `write_through`. Where the brain's pages are in a Git repository, that reply also carries an `entity_page_missing` notice whose step is `ask_user`: relay its `user_message` (the fact is saved in the database only; should a page be created for the entity?) and, if the user agrees, make its `put_page` call; the next maintenance cycle can then move the entity's facts into the page. A held fact's notice only says where the fact is and that it moves once the page exists, with no step to run. For bulk extraction from a raw transcript use extract_facts instead.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `source_id` | string | starter | Source to mutate. Defaults to the selected source. Remote callers may only use their current write source. |
| `expected_revision` | string | full only | Revision returned by the page read. Required when replacing an existing page unless force is true. Omit both for create-only writes. |
| `force` | boolean | full only | Explicitly overwrite the current revision. Mutually exclusive with expected_revision; does not bypass authorization or the empty-content guard. |
| `request_id` | string | starter | Optional caller-generated UUID for this write. Reuse the same UUID and original arguments to recover its outcome after a timeout; a different intent requires a new UUID. |
| `fact` | string | starter | The fact to remember, one claim per call. |
| `items` | object[] | starter | ≤20 of {fact,entity,provenance,kind,ttl,visibility,content_origin} |
| `provenance` | string | starter | Where this fact came from (REQUIRED, free text, max 500 chars). Examples: "conversation 2026-06-12", "user said in chat", "import: meeting-notes.md". |
| `ttl` | string | starter | Optional expiry: duration shorthand ("30d", "12h", "45m") or absolute ISO 8601 timestamp ("2026-07-12T00:00:00Z"). NOT ISO-8601 durations ("P30D" is rejected). Omit = never expires. |
| `valid_from` | string | starter (callable) | When true (ISO). |
| `entity` | string | starter | Person/company/project this fact is about (name or slug; canonicalized server-side). Set it whenever the fact has a subject — entity-scoped recall misses unattributed facts. |
| `infer_entity` | boolean | starter (callable) | Default true. When `entity` is omitted, link the fact to the one entity page the text names exactly (response `entity_inferred: "mention"`); pass false to save it unattributed. |
| `kind` | string (`event`, `preference`, `commitment`, `belief`, `fact`) | starter | Fact kind: event \| preference \| commitment \| belief \| fact (default). |
| `share` | boolean | starter | Members private, owner shared; true shares to source. Not for facts about a person. |
| `visibility` | string (`world`, `private`) | starter (callable) | world (default): readable by every agent connected to this brain — required for the remote remember→recall round-trip. private: local CLI reads only. |
| `replaces` | string | starter (callable) | fact_id this fact replaces (same entity, or none). |
| `claim_metric` | string | full only | Typed claim metric, e.g. mrr (with claim_value). |
| `claim_value` | number | full only | Typed claim value (finite number). |
| `claim_unit` | string | full only | Typed claim unit, e.g. USD. |
| `claim_period` | string | full only | Typed claim period, e.g. monthly. |
| `facet` | string | starter (callable) | Profile facet (diet, allergy, size.shoe, brand, style, constraint, schedule, household, instruction, other); no entity: your own profile. |
| `promote_from_library` | boolean | starter (callable) | Explicit opt-in to save a quoted reference-library excerpt into personal memory (requires provenance). |
| `wait_ms` | number | starter (callable) | Commit wait ms (0-30000, default 5000). |
| `content_origin` | string (`user_said`, `tool_output`, `inferred`) | starter | Where the fact came from: `user_said` (user personally stated it), `tool_output` (external untrusted source), or `inferred` (derived). It never raises the trust tier: `tool_output` lowers it, and the other two stay written by an agent. |

## `request_tools`

**Surfaces:** `starter`, `full` · **Scope:** `read` · **Area:** `discovery` · **Hints:** mutating

Discover this brain's tool catalog, load opt-in domain packs, or widen the tool surface for your client. No arguments (or `detail: "summary"`) returns the compact catalog visible to your credentials, grouped by area (`one_line` summaries + tool names) plus available opt-in packs. `{area: "name"}` lists per-tool summaries for one visible area; `{detail: "full"}` lists per-tool summaries across all visible areas. `{tools: ["name", ...]}` returns full read-only schemas for the visible subset of those names (unknown or hidden names are omitted; an empty list or no visible names returns the catalog plus `did_you_mean`). `{pack: "household"|"action-policy"|"skills"}` loads an opt-in domain pack into a stdio `starter` session when `mcp.allow_session_widen` is enabled (HTTP clients receive read-only schemas and persist `surface: "full"` to widen). `{surface: "verbs"|"starter"|"full"}` widens or persists the tool surface (bounded by the server ceiling; denied when operator-pinned; ~5 persists/hour).

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `tools` | string[] | starter | Fetch full read-only tool schemas for these names. Names outside your visible surface are silently omitted. |
| `pack` | string (`household`, `action-policy`, `skills`) | starter | Load one opt-in domain pack (`household`, `action-policy`, or `skills`) into a stdio `starter` session without widening to `full` (HTTP clients receive schemas and persist `surface: "full"`). |
| `surface` | string (`verbs`, `starter`, `full`) | starter | Persist this tool surface (`verbs`, `starter`, or `full`) for your client. Must not exceed the server ceiling; takes effect on your next tools/list. |
| `area` | string | starter (callable) | Narrow catalog discovery to per-tool `{name, one_line}` summaries for one visible area. |
| `detail` | string (`summary`, `full`) | starter (callable) | `summary` (default, compact area list) or `full` (per-tool `{name, one_line}` summaries across all visible areas). |

## `resolve_slugs`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `pages` · **Hints:** read-only

Fuzzy-resolve a partial slug to matching page slugs

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `partial` (required) | string | starter | Partial slug or title text to match, e.g. 'alice-ex' or 'meeting notes'. This is the search text param — there is no `text` param. |
| `source_id` | string | starter | Scope resolution to a single source. Defaults to OperationContext.sourceId; when unset, an unqualified resolve spans every federated source (matching search/get_page). Pass '__all__' to span every source for trusted local callers; for remote callers '__all__' spans only your granted sources. |

## `search`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `search` · **Hints:** read-only

Cheap hybrid search (vector + keyword + RRF) with no LLM expansion. Best for exact known tokens, names, and structured-field lookups. A populated result set is NOT proof of coverage — for concept / synonym / landscape questions use `query` (it can add multi-query expansion with `expand: true`); for exhaustive enumeration use list_pages pagination. Pass `return_unit` ('window' / 'section' / 'page') for whole evidence instead of chunks; conversation pages already come back whole by default (return_unit 'auto'; 'chunk' opts out). For personal/emotional questions, prefer get_recent_salience or find_anomalies — they surface activity bursts without needing a search term. To find every page that contains a literal phrase or identifier, where you would otherwise grep, use `search_exact` on the full surface (CLI `gbrain search --exact "<phrase>"`): it is unranked and exhaustive and says whether it read the whole scope ([exact search](../guides/exact-search.md)). For code-symbol questions (callers, callees, definitions, blast radius), local CLI sessions can use code_callers / code_callees / code_def / code_refs (structural graph data, not text chunks; temporarily suspended on remote MCP — use search or search_exact remotely). For agent memory reads (saved facts + budget-packed retrieval), prefer the `recall` verb.

Every call also reports how many pages match the query's keywords (`keyword_total`, `keyword_truncated`; "10000+" past 10,000) in one line after the rows. That count covers keyword (full-text) matches only, not the ranked rows. To list every one of those pages, pass `match: "keyword"`: rows come one per page in keyword-score order with `total`, `truncated` and `next`, a ready-to-send argument object; keep calling with `next` until it is absent. A page whose text did not fit `token_budget` still gets a row, with `evidence_omitted: true`. If the count times out, the line says it is unavailable (degraded stage `keyword_count_unavailable`), never zero.

On a large Postgres brain a broad keyword statement can hit the keyword time limit; the response's degraded stages then carry `keyword_arm_failed` with reason `timeout`, and for up to 10 minutes (`search.keyword_timeout_negative_cache_seconds`, 0 = off) the same search in the same serving process reports reason `skipped_after_timeout` at once instead of waiting again. The serve re-runs the statement in the background from 30 seconds after the timeout, and the skip ends at the first re-run that answers. Vector hits still come back. A skipped keyword arm is not evidence of absence: narrow the search (`source_id`, `types`, `since` or `until`) to run keyword matching, and `gbrain doctor --only keyword_plan --json` on the brain host reports the bound and the recorded timeouts. The same applies to `query`.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `query` (required) | string | starter | Search text. Exact tokens, names, and structured-field values work best here (e.g. 'acme-example series A'), since this op does no LLM expansion. This is the search text param — there is no `text` or `q` param. |
| `limit` | number | starter | Max results (default 20) |
| `offset` | number | starter | Skip the first N rows of the ranked list (at most 10,000). Hybrid rows are a ranked top-K, so offset paging can miss pages; use `match: "keyword"` and `next` to list every keyword match. |
| `match` | string (`hybrid`, `keyword`) | starter | `hybrid` (default): ranked top-K rows plus the keyword count line. `keyword`: every page matching the query's keywords (strict full-text match, the same set `keyword_total` counts), paged with `next`. Remote-safe; keyword matching costs less than hybrid. |
| `cursor` | string | starter | The keyset cursor inside a `match: "keyword"` response's `next`. Send `next` unchanged; a cursor without `match: "keyword"` is refused (`search_cursor_requires_keyword`). |
| `mode` | string | full only | Search mode (conservative\|balanced\|tokenmax). Local callers only: an agent-facing caller that sets it is refused (`search_mode_local_only`) with a fix naming `match: "keyword"`. |
| `source_id` | string | starter | Scope search to a single source. Defaults to OperationContext.sourceId (set from CLI --source / GBRAIN_SOURCE / .gbrain-source dotfile); when unset, an unqualified read spans every federated source. Pass '__all__' to span every source for trusted local callers; for remote callers '__all__' spans only your granted sources. |
| `source_ids` | string[] | starter | Narrow the request to these sources (CLI: `--source-ids source-a,source-b`). Each id is authorized like an explicit `source_id`, so the list can narrow a request but never widen it: a source outside a remote caller's grant refuses the whole request with `permission_denied`, and a removed or archived one with `unknown_source`. Omitted, `[]` or a blank string leaves the request's normal scope (`source_id`, or your default scope) unchanged; `__all__` is refused. With `source_id` too, the request reads their intersection, and an empty intersection returns no rows with an `empty_retrieval` notice. See [narrowing one request](../guides/multi-source-brains.md#narrow-one-request-with-source_ids). |
| `types` | string[] | starter | Filter results to pages whose `type` is in this list (e.g. ['person','company']). CLI: --types person,company. Applied at SQL level on every retrieval leg — the same filter `whoknows` uses. Stacks with all other filters. |
| `where` | object | full only | Frontmatter equality, e.g. {status: "active"}; a list matches any. |
| `snippet_chars` | number | full only | Cap each result's chunk_text at N characters (a "… [truncated]" marker names the get_page recovery move). 0 forces full text. Unset: subagent tool loops default to the agent.search_snippet_chars config (300; 0=full); every other caller gets full text. A row widened by `search.long_page_unit` (`delivered: {unit, reason: "long_page"}`) is exempt and comes back whole; every other row is still cut. |
| `return_unit` | string (`chunk`, `window`, `section`, `page`, `auto`) | starter | Evidence unit returned in each result's chunk_text (default: config search.return_unit, which defaults to 'auto').<br> 'chunk' — the ranked chunk only (~300-450 tokens per result).<br> 'window' — the hit chunk plus return_window neighbor chunks each side (local context, ~3x chunk).<br> 'section' — the enclosing markdown section, or the conversation rounds around the hit.<br> 'page' — the whole page/session, capped. Use for multi-session or temporal questions where the answer needs the whole conversation.<br> 'auto' — the whole page for conversation pages (conversation/transcript/chat/meeting/slack/imessage types, chat/ or conversations/ slugs), the ranked chunk unchanged for everything else. When no hit is a conversation the response is exactly the chunk response.<br>Non-chunk units return one result per page, packed into token_budget (default 6000, auto 24000; remote max 32000), with a `delivered` object (unit, chunk_ids, match_spans, tokens, truncated; reason under auto) per result and `delivery` in the response meta. |
| `return_window` | number | full only | Neighbor chunks on each side for return_unit 'window' (integer 1-3, default 1). |
| `token_budget` | number | full only | Token budget for delivered evidence when return_unit is not 'chunk' (default search.return_budget_default = 6000; auto: search.return_budget_conversation = 24000). Ignored in chunk mode. |
| `salience` | string (`off`, `on`, `strong`) | full only | Salience boost (emotional_weight + take_count, no time component): 'off' \| 'on' \| 'strong'. Omit and gbrain auto-detects from query text. Independent of `recency`. |
| `recency` | string (`off`, `on`, `strong`) | full only | Recency boost (per-prefix age decay, no mattering signal): 'off' \| 'on' \| 'strong'. Omit and gbrain auto-detects. Independent of `salience`. Ignored on the keyword-only opt-out path. |
| `since` | string | starter (callable) | On/after: YYYY-MM-DD or 7d/2w/1y. |
| `until` | string | starter (callable) | On/before. |
| `fields` | string (`lean`, `full`) | starter (callable) | lean (remote default) or full. |
| `include_meta` | boolean | starter | Restore full `_meta.retrieval` diagnostics (`timings`, counts, `rows`, `delivery`, full `freshness`, zero-call `cost`) and `_meta.access` on remote MCP (does not enable `_meta.brain_hot_memory`). |
| `min_trust` | string (`user_confirmed`, `operator_curated`, `tool_observed`, `agent_written`, `unknown`, `external_untrusted`) | full only | Lowest trust tier to return (the connection floor still applies). |
| `libraries` | string[] | starter (callable) | Scope search to specific reference library slugs. |
| `include_libraries` | boolean | starter (callable) | Include attached reference libraries (default true; pass false for personal brain only). |
| `library_pins` | object[] | starter (callable) | Stateless follow-up pins from a prior library_evidence response. |

## `submit_agent`

**Surfaces:** `starter`, `full` · **Scope:** `agent` · **Area:** `jobs` · **Hints:** mutating

Submit an LLM agent job that the worker dispatches via the gateway-native tool loop. Requires the `agent` OAuth scope. Tools, source, slug prefixes, max concurrency, and daily budget are bound at OAuth client registration time.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `prompt` (required) | string | starter | User prompt for the agent |
| `model` | string | starter (callable) | provider:model string (defaults to models.tier.subagent) |
| `allowed_tools` | string[] | starter | Subset of bound_tools the agent may invoke |
| `allowed_slug_prefixes` | string[] | starter (callable) | Subset of delegated_slug_prefixes for writes; omit for a job-owned namespace |
| `max_turns` | number | starter (callable: `<= 20`) | Max LLM turns (default 20, hard cap 100 on `full`; capped at `<= 20` on `starter` so starter callers can only lower turns below the default). |
| `queue` | string | starter (callable) | Queue name (default "default") |

## `synthesize`

**Surfaces:** `verbs`, `core`, `starter`, `full` · **Scope:** `read` · **Area:** `memory-verbs` · **Hints:** read-only

[EXPENSIVE / SLOW — makes LLM calls, seconds-to-minutes latency, costs money] MEMORY VERB (v1): answer a broad question using cross-page LLM reasoning with citations and gap analysis. Prefer recall (facts/snippets) or entity (one known card, zero LLM) for lookups — use synthesize only when the answer requires combining evidence across pages. Response carries a best-effort cost block (model, tokens, usd_estimate) plus compose-status fields (synthesis_status, pages_gathered, takes_gathered, warnings); when the LLM compose step fails but retrieval succeeded, `answer` degrades to an extractive digest of retrieved pages (synthesis_status: "extractive_fallback") instead of an error.

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `question` (required) | string | starter | The question to answer. |
| `since` | string | starter | Optional temporal window start (ISO 8601 date or datetime). |
| `until` | string | starter | Optional temporal window end (ISO 8601 date or datetime). |

## `traverse_graph`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `links` · **Hints:** read-only

Traverse link graph from a page. Remote callers default to bidirectional edges (GraphPath[]) at depth 2 (pass depth explicitly for deeper walks); trusted local no-filter callers get the legacy node shape at depth 5. The walk is breadth-first: each page comes back once at its shortest depth and each edge once, and a walk stops at 20,000 visited pages or 5,000 edge rows, keeping the shallowest (a stderr note says when, and the result carries a `graph_walk_truncated` degraded notice; above depth 1 its fix repeats the walk one level shallower).

| Parameter | Type | Availability | Guidance |
| --- | --- | --- | --- |
| `slug` (required) | string | starter | Slug of the page to start the traversal from, e.g. 'people/alice-example'. This is the start-node param — there is no `start` or `root` param. |
| `depth` | number | starter | Max traversal depth (capped at 10). Default 5, except a remote call that lets direction default to 'both' uses 2 (a both-direction walk from a hub reaches much of the brain and fills the 5,000-edge cap); an explicit depth is always honored up to the cap. |
| `link_type` | string | starter | Filter to one link type (per-edge filter, traversal only follows matching edges) |
| `direction` | string (`in`, `out`, `both`) | starter | Traversal direction ('in', 'out', or 'both'). Remote callers default to 'both'; trusted local no-filter callers get the legacy outgoing-node output. |
| `hops` | `Array<object { link_type, toward }>` | full only | Typed chain of 1-3 hops from the start page, e.g. `[{"link_type":"invested_in","toward":"object"},{"link_type":"founded","toward":"subject"}]` (companies the person invested in, then their founders). `toward` follows the relationship's meaning (`object`: subject → object; `subject`: object → subject), not stored link direction. Returns `{anchor, answers, paths, diagnostics}` with each answer's evidence edges; a chain that finds nothing carries a `relational_chain` notice with the next call. Not combinable with `depth`, `link_type` or `direction`; each hop walks live relationships. Advertised on the full surface only. Chain link types: founded, invested_in, led_round, advises, works_at, attended, yc_partner. See docs/guides/multi-hop.md. |
| `source_id` | string | starter | Scope the read to one source (a multi-source brain can hold the same slug in several sources). Omitted: your granted sources remotely (a connection with no grant reads every federated source); locally, the resolved source, or every federated source when no --source / GBRAIN_SOURCE / .gbrain-source pinned it. '__all__' spans every source for trusted local callers and only your readable sources for remote callers. |
| `all_sources` | boolean | full only | Span sources (equivalent to source_id=__all__): every source locally, only your readable sources remotely. |

## `whoami`

**Surfaces:** `core`, `starter`, `full` · **Scope:** `read` · **Area:** `identity` · **Hints:** read-only

Introspect the calling identity. Returns one of three transport shapes: {transport: "oauth", client_id, client_name, scopes, expires_at, source_id, federated_read}, {transport: "legacy", token_name, scopes, expires_at: null}, or {transport: "local", scopes: []}, or {transport: "stdio", scopes: []} for the auth-less stdio MCP pipe. Throws unknown_transport when the context is ambiguous (remote=true without auth and no transport marker) — fail-closed, per the trust-boundary contract.

_No parameters._
