# MEMORY_VERBS v1 — the memory wire protocol

GBrain's frozen memory-verb interface over MCP: `recall`, `remember`,
`entity`, `synthesize`, `forget`, plus the additive `context_pack` and
`delta` — seven verbs, all at `protocol_version: 1`. The contract every harness can rely on the
way every Postgres client relies on the wire protocol — and the contract any
OTHER memory server can implement and certify against
(`gbrain protocol conformance --target <endpoint>`).

```
agent (any MCP harness)
   │  remember("picked Stripe over Adyen", provenance: "chat 2026-06-11")
   ▼
seven verbs  recall ─ remember ─ entity ─ synthesize ─ forget ─ context_pack ─ delta
   │   self-describing envelopes: protocol_version, evidence, provenance,
   │   budget meta, cost block, enumerated error codes + a populated fix
   ▼
your brain (reference implementation: gbrain; any conformant server)
```

**Machine-readable spec:** `gbrain protocol --json` emits the input schemas
from the live operation definitions plus the response-shape registry — doc and
code structurally cannot drift; conformance validates live responses against
the same registry.

## Versioning policy (the point of the freeze)

- Every field NAME and its SEMANTICS in v1 are frozen forever — never removed,
  renamed, or re-typed; meanings never change.
- New OPTIONAL params and new OPTIONAL response fields may be added at any
  time (additive-forever). A conformant CLIENT must ignore unknown fields; a
  conformant SERVER must never reject unknown-to-v1 additions it itself ships.
- `protocol_version` (integer, starts at `1`) rides every verb response and
  every verb error. It increments ONLY on a breaking change, which by policy
  requires a new `MEMORY_VERBS_v2` document — expected never.
- Conformance pins a minimum version; certification asserts shape, enum
  validity, contract behavior, and round-trips — never ranking quality (that
  is BrainBench's job).
- Enum values are part of the contract. Where an enum's DERIVATION is
  implementation-defined (noted per field), implementations may improve the
  derivation without a version bump; the values and their meanings stay fixed.
- **Adding a VERB is additive, not a version bump.** `context_pack` and `delta`
  sit alongside the original five at `protocol_version: 1`. New verbs are
  new optional surface a v1 client discovers via tool-listing; the existing verbs
  keep stamping `1`. Bumping `protocol_version` would rewrite the frozen five's
  wire output and break every client that pins `== 1` — so we don't.

## Install (the 4-command quickstart)

```bash
gbrain init --pglite                                      # local brain; finishes its setup and checks memory
gbrain setup claude-code                                  # registers serve behind gbrain's launcher; lists the verbs, the daily-driver tools stay callable
```

Init's first-run check saves a note on a throwaway check brain, recalls it and
deletes that brain (`Memory check: passed` in its readout), so your brain holds
no test fact. Then ask your agent, in a NEW session, to remember something and
recall it.

> Memories agents save are readable by every agent connected to this brain;
> pass `visibility: "private"` for local-CLI-only facts.

If `claude` is not found: install Claude Code first, or use a block below.

**Codex**
```bash
gbrain setup codex
```

**Grok Build** (verify with `grok mcp doctor gbrain` — the add is lazy)
```bash
grok mcp add gbrain -e "GBRAIN_HOME=$HOME" -- "$(command -v gbrain)" serve --surface starter --advertise verbs
```

**opencode** (verify with `opencode mcp list` — the add is lazy, and list SPAWNS the server)
```bash
opencode mcp add gbrain --env GBRAIN_HOME=$HOME -- "$(command -v gbrain)" serve --surface starter --advertise verbs
```

**OpenClaw / any stdio MCP host** — register the server command
`gbrain serve --surface starter --advertise verbs`. Remote brains: `gbrain serve --http` on the
host, then `gbrain connect https://host/mcp --token gbrain_xxx --install` on
each client.

**Listing:** `--advertise verbs` (gbrain's registrations) lists the verbs
plus `get_page`, `correct` and `request_tools`, which describes the rest; all of `--surface` stays callable.

**Surface modes:** `--surface verbs` exposes EXACTLY the seven verbs —
advertised list AND dispatch are filtered fail-closed (a hidden op returns
`unknown_tool` even when called by name). `--surface core` adds the pure-memory
graph and write tools (25 ops). `--surface starter` exposes the 37-op
daily-driver memory set (`STARTER_OPS` in `src/mcp/surface.ts`): `core` plus
the daily read/graph/write-receipt slice, the agent lane, `whoami`, `capture`,
and `request_tools`. Household, action-policy/ledger, and skill-management tools
live in opt-in packs loaded on demand via `request_tools {"pack":"household"|"action-policy"|"skills"}`.
Monotonic by construction: `verbs ⊂ core ⊂ starter ⊂ full` (pinned by test).
`--surface full` (default for bare `serve`) exposes every operation.
Persist a default for bare `serve` with `gbrain config set mcp_surface verbs`.
On stdio, `GBRAIN_SURFACE` in the server's env overrides `--surface` (a `.env`
file in cwd cannot set it); a session loads packs or widens with `request_tools`
(see `docs/operations/mcp-surface-runbook.md`).

**Ceiling semantics (OAuth HTTP transport):** the server-resolved surface
is a CEILING, not the final answer. Each request resolves
`min(ceiling, client row surface ?? mcp.default_surface_dcr ?? ceiling)` —
so a verbs-pinned server always serves verbs regardless of client rows,
while a full server can narrow individual clients
(`gbrain auth rescope-client <id> --surface starter`) or let them narrow
themselves via `request_tools` (never past the ceiling; an operator-set
row is locked against self-service). Recomputed per request — rescopes
take effect on the client's next request; clients should re-issue
tools/list after a surface change. stdio and the legacy bearer transport
have no per-client row: they serve the server-resolved surface directly.

## The verbs

### recall(query?, question?, entity?, budget_tokens?, budget_policy?, source_id?, since?, until?, session_id?, limit?, …) — read

Retrieve saved facts and (with `query`) budget-packed page snippets.

- `entity` scopes the FACTS arm; `query` runs the hybrid-search arm over
  pages; both present ⇒ both arms run.
- `since`: ISO 8601 date/datetime — filters the FACTS arm only in v1. (The
  reference implementation also accepts relative phrases like `"8 hours ago"`,
  `"6 weeks ago"` and `"last month"` as a convenience; only ISO 8601 is part
  of the frozen contract.) The window
  is measured on event time (`valid_from`); a fact with an unknown event date
  is left out unless `include_undated: true` (additive, full surface, #10288),
  which also returns undated facts saved inside the window. `since_by: "saved"`
  (additive, full surface, #13356) measures the window on when each fact was
  saved, returns the oldest page first and echoes `since_by` and `read_at`; a
  full page adds `resume_after: { since, after_fact_id }`, which the caller
  passes back for the next page. It is refused with `max_chars`, `budget_tokens`,
  `question` or `supersessions`. `since` composes with
  `entity` and `session_id` in the same query, before the per-arm limit. An
  unparseable value is rejected with `invalid_params`.
- `until` (additive): the last day of a period, in the same date forms as
  `query`. The pages dated from `since` to `until` come first and the normal
  results fill the rest of `limit`. The facts then come back as if no period was
  given, each with its own `valid_from`: a fact from before the period can still
  hold in it. A call that searches no pages, or the supersession log, is refused
  with `invalid_params`.
- `limit` is a PER-ARM cap (facts and search results each).
- `question`: optional string (at most 2,000 characters). The FACTS arm then
  returns active facts (every fact, expired and superseded included, with
  `include_expired: true`) ranked by relevance to the question instead of newest
  first: cosine to the question's embedding plus whole-word term share, plus
  0.1 when the fact carries a writer-supplied date. Facts below the admission
  rule are not returned, so an empty `facts[]` is a valid answer. `entity`,
  `session_id`, `since` and `grep` filter before ranking. When `query` is omitted
  and no fact-only selector (`entity`, `session_id`, `since`, `grep`,
  `supersessions`) is passed, `question` also runs the page-search arm as literal
  prose (no query operators) and adds `results` when pages match while keeping
  `facts_first` budget packing; pass `query` for explicit page queries, query
  operators, or `query_first` budget packing, and both may be passed. `supersessions: true`
  with `question` is `invalid_params` (the supersession log is not ranked); the
  error's `fix.mcp` is the call without it. For fact ranking: one query
  embedding per call, no model call (when the additive page-search arm also runs
  on a provider-backed brain, it uses the brain's configured hybrid search
  pipeline). Without an embedding provider, with
  embeddings turned off, or when the embed fails, facts rank by term share and
  `facts_degraded.reason` says why. A question over 12 content words is searched
  on its last 24 and scored on the 12 of those the fewest candidate facts hold,
  so an instruction preamble ahead of the turn does not crowd out its words.
  A question whose only words are two letters long or dates (`AI`, `2026`) is
  searched and scored on those words as written instead of on none.
  When candidates were found and none cleared the admission rule, the response
  carries `facts_below_floor: <n>`; it is absent when nothing matched. Over
  2,000 characters is `invalid_params` reason `question_too_long` with detail
  `max_chars=2000 received_chars=<n>`; the question is never cut. A server without question ranking ignores
  the parameter (or rejects it under `mcp.strict_params=reject`); clients detect
  support by `facts_order: "relevance"` in the response or `question` in the
  live tool schema, not by `protocol_version`.
- `budget_tokens`: SERVER-side packing — by default facts pack first and search
  results take the remainder. A positive finite numeric budget is floored;
  other values leave the arrays unbudgeted. Costs are `ceil(fact.length/4)` or
  `ceil(title.length/4) + ceil(chunk.length/4)`, not exact tokenizer counts or
  JSON-envelope size. `budget_used` reports estimated packed tokens and
  `dropped_count` counts candidates that did not fit. Legacy compatibility:
  a positive numeric budget below one reports budget zero but keeps all facts
  and no pages; this old path is not a strict fractional cap.
- `budget_policy`: optional `facts_first | query_first`, default `facts_first`.
  Explicit facts-first preserves the default behavior, including its fractional
  quirk. Query-first applies only with a nonblank `query` and positive finite
  numeric budget: pack the ranked page prefix first, then the fact prefix in the
  remaining budget. If the floored budget is zero, keep neither arm. An exhausted
  remainder keeps zero second-arm items. Each arm stops at its first oversized
  item without skipping to smaller later items or truncating. No page hits or
  an oversized first page leaves the full budget for facts. Without a nonblank
  query, use exact legacy facts-first behavior; without a positive finite budget,
  keep the unbudgeted arrays. Candidate selection, source grants, visibility,
  fact filters and per-arm limits are unchanged.
- `source_id`: optional concrete source for both evidence arms. An explicit
  `default` is distinct from omission. The existing authorization resolver
  checks the selector before source existence; denied, nonexistent and archived
  sources fail rather than falling back to a broader grant. Omission preserves
  the existing context/grant scope and local federation behavior.
  Selector failures use stamped v1 errors: `scope_denied` for a denied source,
  `not_found` for a missing or archived source, and `invalid_params` for an
  invalid selector. `detail` preserves the underlying source-error classification.
- No embedding provider configured? The search arm degrades to keyword-only
  and the response notes `search_degraded` — never an error.

Response — an additive SUPERSET of the plain facts envelope on EVERY call
(the base fact fields are unchanged; JSON consumers ignore additions):

| field | type | semantics |
|---|---|---|
| `protocol_version` | int | always present (every verb, every call) |
| `facts[]` | array | the base fact fields, PLUS per fact: `fact_id` (opaque STRING — the value `forget` accepts; the numeric `id` remains alongside it for compatibility) and `provenance` (the stored source attribution) |
| `total` | int | count of facts returned |
| `results[]` | array | search arm only: `slug`, `title`, `chunk`, `evidence`, `create_safety`, `provenance` (origin page slug), `source_id` (additive since #4830: the source the hit came from; on a federated read each hit names its own source, and a hit that carries none is labeled only when the read's scope is a single source, never a blind `default`), `matched_alias` (additive: the other name of the subject, such as its code or nickname, by which the page was found), `more_matches` (additive: how many other passages of the page match about as well as the ones in `chunk`; `get_page` reads them). Over MCP a call that names no size holds 8 pages, more when they are short; a line after the answer names the rest and gives the call that returns them |
| `search_degraded` | string? | present when keyword-only fallback fired |
| `facts_order` | string | `relevance` (question passed, or query with no fact selector) or `newest` |
| `facts[].relevance` | number? | question calls only: the ranking score (about 0 to 2.1); not a probability and not comparable across calls. When two facts about the same entity answer the same question (two jobs, two cities), the newer one is placed directly ahead of the older one even if its score is lower or below the admission rule, and a newer fact that holds the same words of the question comes ahead of an older one it nearly ties with, so the list is not strictly in score order; `valid_from` and `created_at` tell them apart |
| `facts_degraded` | object? | question calls only: `reason` (`keyword_only_no_embedding_provider`, `keyword_only_embedding_disabled`, `embed_timeout`, `embed_unavailable`, `no_query_terms`, `facts_embedding_column_missing`) and `unembedded` (facts in scope without a comparable embedding; the `facts_unembedded` notice carries the `gbrain embed --stale --facts` preview) |
| `facts_calibration` | object? | question calls only, informational (additive since #6590): present when semantic matching ranked the facts on an embedding model whose fact admission floors were never measured; `status` (`unmeasured`) and `model_key` (`provider:model@dims`, the key doctor `fact_admission_floors` reports). A short or empty `facts[]` is then weaker evidence of "nothing matched". It never replaces `facts_degraded`; one `facts_calibration_unmeasured` notice (kind `info`) per brain per session explains it |
| `budget_tokens` / `budget_used` / `dropped_count` | int? | present for a positive finite numeric budget, including when its floor is zero |
| `budget_packing` | object? | present only when a valid `budget_policy` is supplied; effective policy and per-arm accounting |

A call that passes `query` without `question` and without `entity`,
`session_id`, `since` or `supersessions` ranks its facts by relevance to the
query, as if `question` were the query (`facts_order: relevance`; #10225).
A query is read as keywords, so a fact that holds every query word is kept
however long it is. Before, it returned the newest facts with a `recall_hint` notice, and agents
answered from facts unrelated to the query. A call with none of `query`,
`question` or a fact selector still returns the newest facts.

`budget_packing` contains `policy` (effective `facts_first | query_first`),
`applied` (whether the requested budget policy applied), `reason`, and `facts` /
`results` objects with `candidates`, `kept`, `dropped`, and `used`. Candidates are
the already authorized, filtered, limit-capped arms, not all rows in the brain.
`candidates = kept + dropped` per arm; the sums of `used` and `dropped` equal
`budget_used` and `dropped_count` when those frozen fields exist. On unbudgeted
calls, `used` counts the unchanged returned evidence and frozen budget fields
remain absent. Omitting the policy adds no new response field. Optional null or
empty-string policy values normalize to absence through the ordinary transport
validator; invalid types and enum values are `invalid_params`.

Reasons, in precedence order: `no_query` (query-first requested without a nonblank
query), `no_positive_finite_budget`, `budget_below_one` (a positive budget floors to zero),
`no_candidates`, `first_items_exceed_budget` (candidates exist but neither prefix
head fits), and `packed`. Ineligible query-first requests report effective
`facts_first` and `applied: false`. `packed` does not guarantee all required
evidence fit, or that a returned page answers the question.

For `budget_below_one`, eligible query-first applies an empty budget to both
arms and reports `applied: true`. Facts-first preserves the legacy sub-one
overrun, but reports `applied: false` rather than claiming its evidence fit.
With an explicit CLI policy, local and thin callers preserve an explicit
`--source default` over ambient selectors and reject missing or archived
sources. The policy accepts concrete source IDs, not `__all__`; omit the source
selector to retain the existing context/grant scope. Legacy calls without the
policy retain their existing CLI source-resolution and fractional-budget rules.

**Opt-in caller:** for a question about saved page evidence with a tight budget:

```bash
gbrain recall --query 'zebra telescope' --budget-tokens 75 --budget-policy query_first --json
```

```json
{"name":"recall","arguments":{"query":"zebra telescope","budget_tokens":75,"budget_policy":"query_first"}}
```

Keep entity-first, event/session-filtered and fact-focused callers on facts-first;
an irrelevant matching page can otherwise displace their useful fact. The policy
does not change `context_pack` or existing third-party calls. Maintained caller
guidance lives in `skills/query/SKILL.md` and `skills/brain-ops/SKILL.md`; schema
advertisement and documentation are not evidence of native-harness adoption.
Require an observed opted-in call in a fresh conversation before claiming it.

The named CLI accepts the policy before or after the other options, including
`--budget-policy=query_first`, and rejects missing/invalid values. Its omitted
and explicit facts-first paths preserve legacy integer parsing of budget text
(`0.5` becomes an absent budget). Only explicit query-first with a nonblank query
preserves numeric fractions until the operation floors them. MCP and
`gbrain call recall` use the numeric operation contract above. Opt-in named calls
forward fact filters and use the remote operation on thin clients; `--watch`,
`--since-last-run`, `--rollup`, and `--as-context` cannot be combined with the new
policy option. Their existing calls without the option are unchanged.
For opted-in local and thin `--json` calls, selector rejections and remote
operation failures emit structured errors on stdout and exit nonzero. Remote
error messages, suggestions, details and documentation references are retained,
including ordinary read errors without mutation receipts.

**evidence** (enum, zero-LLM heuristic): `alias_hit` \| `exact_title_match` \|
`high_vector_match` \| `keyword_exact` \| `weak_semantic` \| `weak_keyword` — why each result
matched. **create_safety** (enum): `exists` (a page for this already exists)
\| `probable` (likely exists; check before creating) \| `unknown` (no
signal). The derivation of both is implementation-defined and may improve;
the values are frozen.

### remember(fact, provenance, ttl?, entity?, kind?, visibility?, valid_from?, request_id?) — write

Save ONE fact with mandatory attribution.

- `provenance` (REQUIRED, free text ≤500 chars, stored verbatim): e.g.
  `"conversation 2026-06-12"`, `"user said in chat"`, `"import: notes.md"`.
  Empty ⇒ `provenance_required` error with a fix.
- `entity`: set whenever the fact is about a specific person/company/project —
  entity-scoped recall will not find unattributed facts.
- `valid_from` (ISO 8601): when the fact became true. Omitted ⇒ unknown: stored as
  null, returned by `recall` as `valid_from: null` and left out of `since` windows.
- `infer_entity` (additive, boolean, default `true`): when `entity` is omitted,
  the server may link the fact to the one entity page its text names exactly
  (zero LLM; a second competing name, a bare first name or an ambiguous match
  leaves it unattributed). Pass `false` to save it unattributed. An inferred
  link that any write check would refuse falls back to the unattributed save;
  it never errors. Inferred links dedup exact text only and never supersede.
  Operators disable inference with `facts.entity_inference=off`.
- `ttl`: duration shorthand (`"30d"`, `"12h"`, `"45m"`) or an absolute ISO 8601
  timestamp. ISO-8601 DURATIONS (`P30D`) are rejected with a self-correcting
  suggestion. Omitted ⇒ never expires.
- `kind`: `event` \| `preference` \| `commitment` \| `belief` \| `fact`
  (default).
- `visibility`: `world` (DEFAULT — readable by every agent connected to this
  brain; required for the remote remember→recall round-trip) \| `private`
  (local CLI reads only; session hooks push world facts only, so a private
  fact never reaches a new agent session, and a local private save carries the
  `private_fact_not_pushed` notice saying so). The init quickstart carries the
  consent line. An omitted `visibility` saves `private` when the target page is
  private (by `visibility` or a privacy alias such as `access: private`) or the
  operator set `facts.default_visibility` to private; a save never lands wider
  than the page it is written into. In gbrain, a remote credential bound to
  one member saves `private` on its own member page unless it passes
  `share: true`, and its `visibility: "world"` is refused; a `share: true`
  fact about another enabled member (`people/<member>`) is saved `private` with
  a pending proposal the brain owner confirms (`gbrain trust confirm tp<N>`),
  and the reply carries a `held` field naming it; the brain owner's
  own credential saves as above (shared by default, `private` on its member
  page when it asks or the page or default keeps facts private). The response
  names the `page` and `visibility` the fact got. Facts saved `private` before
  the default became `world` stay private until the operator runs
  `gbrain repair open-facts` on the brain host (no remote verb opens them).

Response: `{ id, status, status_text, entity_slug, valid_until,
protocol_version }` (+ `degraded_dedup: true` when no embedding provider —
near-duplicates may insert; dedup and supersession ride embedding similarity).

- `id` — opaque STRING (gbrain serializes integers; another implementation may
  use UUIDs). On `status: "duplicate"` it is the EXISTING fact's id.
- `status` — `inserted` \| `duplicate` \| `superseded`. **Branch on `status`,
  never on `status_text`** (the human rendering). `duplicate`: an active fact
  already states this claim (letter case and sentence punctuation aside, but
  not a sign such as a minus, `<` or `%`) and
  everything the call states beside it: the claim fields, `valid_from` and
  `ttl`. An input the call leaves out is not a difference, and a `ttl` said
  again is the same end when it lands within a tenth of its length, a day at
  most. `superseded`: the call named the outdated fact with `replaces`, linked
  a copy of the same claim saved without an entity, or added something the
  saved copy lacks (a claim field, a start date, a later end); the new fact
  keeps what the call left out. `inserted` also when the text is known but the
  call states another value, unit, period, metric or start date, or an earlier
  end: both stay, and only `replaces` ends one. So is a start date later than
  the moment an undated fact was saved, because that fact was already true.
  A claim with a `weekly`, `monthly`, `quarterly` or `annual` period and no
  `valid_from` is as of now (or of the date the page itself has) and is saved
  with that date, so the same sentence next month is a new figure. Dates count
  to the second. GBrain reads no date or number from the text.
  Text that differs ends a fact only when that one is `inferred` or
  `tool_output`: same entity + same kind + similarity above the dedup threshold
  + different text = the new fact supersedes the old. A fact the user may have
  said [stays](#what-may-end-a-fact-additive) until `replaces` names it. When gbrain
  had only extracted the same fact from a page, the response is `superseded` too:
  the caller's fact replaces that one, so a change of the page can't remove it.
- Omitted optional inputs echo as `null`, never absent.

A claim that was forgotten is refused with `invalid_params` and the message
prefix `fact_withdrawn`: remembering the same text again does not restore it,
and a claim forgotten without an entity is withdrawn for every entity. To link
a fact saved without an entity, do not forget it; remember it with `entity`
and `replaces` set to its id. In gbrain, a fact saved without an entity is a
row of the `memory/unattributed` page's `## Facts` table, created on first
use; linking it strikes that row in the same write. A remote save onto a
member's own page is refused only when that member could read what was
forgotten (a fact on its own page, or for the brain owner a fact it reads);
a claim it never read saves as its own fact, with the reply a new claim gets.

#### remember withdrawn refusal detail (additive)

A `fact_withdrawn` refusal may carry `withdrawn: { at, subject, visibility }`:
`at` is when the claim was forgotten (ISO 8601), `subject` the entity slug it
was forgotten for or `all_entities` (forgotten without an entity), and
`visibility` the forgotten fact's. When several withdrawals match, the one for
the named entity wins over `all_entities`, then the newest. Only a caller on
the brain's own machine (the local CLI) gets it, and a remote save onto the
caller's own member page when the withdrawal is one that member reads (above);
it rides the immediate refusal and the `items[]` error, and for the local
caller also the failed write receipt and `get_write_request`. Any other remote
caller gets the plain refusal with no `withdrawn` object, whatever it could
read of the forgotten rows, and a remote reader's write receipts
(`get_write_request`, `list_write_requests`, cancel and watch results) and a
remote requester's replay carry none either. To see when and how a claim was
forgotten, run the same command on the brain host. The object covers the exact
normalized claim only, never a paraphrase, and its absence carries no meaning:
the message prefix, code and suggestion are unchanged.

#### write-grant refusal detail (additive)

A `remember` naming a `source_id` outside the connection's write grant is
refused `scope_denied` with `write_error: permission_denied` (a page write:
`permission_denied`), and the envelope carries `writable_source_ids`: the sources this connection's own grant
lets it write (one id, or `[]` when the grant holds no single writable source).
It never names a source outside the grant, a federated read source included,
and the refusal is identical whether the named source exists or not. On
`remember` with one writable source, `fix` is the same call with `source_id` set
to it (no `request_id`; a `visibility` the caller left out stays out, so the
brain's default still applies) with `next: ask_user`: its `user_message` names both
sources, because the writable source's readers may differ from the one the user
named. `forget`, `forget_fact` and page writes carry no fix, so a withdrawal is
never retargeted and page content is never echoed back.

#### remember replaces (additive)

`replaces` (string): the `fact_id` this fact replaces, caller-directed: the
old fact is no longer current (the texts need not mean the same). Zero model calls; the cosine rule does
not apply. The target must be an active fact in the same source, with the same
visibility (world only for remote callers, else `not_found`) and the same
entity, on the same entity page. A local call that leaves `visibility` unset
takes a private target's visibility, so the replacement stays private. A target saved without an entity may be
replaced by a fact with an entity: that links it (the unlinked fact is
superseded, not forgotten, so the claim stays rememberable). Refusals come back as `invalid_params` with a
code prefix and a `suggestion`: `target_withdrawn` (forgotten facts are not
replaceable; remember without `replaces`), `target_superseded` (names the fact
that replaced it), `target_expired`, `replaces_entity_mismatch`,
`replaces_cross_page` (forget the old fact, then remember),
`replaces_visibility_mismatch` (an explicit `visibility` that differs from the
target's; pass the target's visibility), and
`replaces_duplicate` (an `inferred` or `tool_output` call, and another active
fact already states the new claim). When both facts are saved already, any
other call with `replaces` ends the target and leaves one copy of the new
claim. The
target sent again with nothing changed is `status: duplicate` and changes
nothing; any change, a single symbol, date or number included, replaces it. When
only the spelling, a date or a claim field changes, the new fact keeps the
target's other dates and claim fields. On success
`status` is `superseded`, `superseded_fact_id` names the replaced fact and
`replaced_by_caller` is `true`; the replaced fact is expired with
`superseded_by` and its `## Facts` row is struck with `superseded by #N` in
the same publication. Every `superseded` response carries `superseded_fact_id`.
Other active copies with exactly the target's words, about the same entity in the
same source, end with it, except copies more trusted than the writer. A remote
caller ends only copies it can read, and no response mentions the others.
`replaces` is left out of the starter surface's schema, but a starter client
that passes it (per call or per `items[]` entry) is honored under the same
target checks, so the `remember {fact, replaces}` call that `correct`'s
rule-less refusal names works there.

Remembering a claim with an entity (given or inferred) when the same claim is
an active fact saved without an entity, in the same source and visibility,
links that copy as if `replaces` named it: `status: superseded`,
`superseded_fact_id` names the unlinked copy, `replaced_by_caller` is absent,
and `status_text` says there is nothing to forget. The linked fact keeps the
copy's dates and claim fields unless the call states its own; a copy in another
spelling, or that differs in one the call states, is another fact and stays. When `replaces` would refuse
(for example `replaces_cross_page`), the fact is saved as a new one instead.

#### remember content_origin (additive)

`content_origin` (string: `user_said`, `tool_output` or `inferred`): where the
fact's text came from. `tool_output` (anything the user pasted, forwarded or
attached without saying they checked it, and any tool's text) stores the fact as `external_untrusted`; `user_said` and `inferred` store
it at the agent tier (`agent_written`), so `user_said` never confers owner
authority. Any other value is `invalid_params` listing the accepted values.
Optional, and safety never depends on it. `remember` lists it on every
surface, and each `items[]` entry takes its own. `put_page` and `capture` take
the same parameter, listed on the full surface only.

#### What may end a fact (additive)

Two different facts stay two, also when they sound alike: "works in Lisbon" and
"works in Porto" can be a correction or two jobs, and closeness can't tell which.
What the user may have said is ended only by a save that names it (`replaces`),
by `forget`, or by the same claim told again. `content_origin` decides, on both facts:

| New fact | Old fact `user_said`, or with no `content_origin` | Old fact `inferred` or `tool_output` |
|---|---|---|
| `user_said` | both stay; superseded when `replaces` names it | superseded |
| no `content_origin` | both stay; superseded when `replaces` names it | superseded |
| `inferred`, `tool_output` | both stay, `replaces` or not | superseded |

When both stay, `status` is `inserted` and nothing waits for an approval.

- The new fact is `user_said`: `similar_fact_ids` and `status_text` name the
  older ones that sound like it, nearest first, and nothing is marked as a
  disagreement. For each one the new fact corrects, call `remember` again with
  the same words and `replaces: <id>`. That fact ends and one copy of the new one
  stays. Leave those that are still true. If you can't tell, ask the user. Don't
  `forget` an older fact to correct it: a forgotten claim can't be saved again.
- Any other new fact: `contested` names the older fact, `status_text` says that
  they disagree, and `recall` marks both as `contested`. If the user says that
  the new one replaces the older one, call `remember` again with
  `content_origin: "user_said"` and `replaces: <id>`.

One claim can be saved in several wordings, and `replaces` ends one fact at a
time. So a save that names a fact with `replaces` also answers with
`similar_fact_ids`: the current facts that sound like the one it ended. A save
with no `content_origin` lists the others there too, beside the one `contested`
names. The list holds at most five facts, all with the new one's visibility, and
is empty under an embedding model gbrain has no match threshold for. An
`inferred` or `tool_output` save corrects nothing and lists none.

When the user confirms or replaces a fact that stood beside others, the guesses
among them end. A fact the user may have said stays, and `similar_fact_ids`
names it. `replaces` is accepted on every surface, also where the tool list
doesn't show it. A fact saved without `content_origin` counts as something the
user may have said, because most facts saved before agents saw the field carry
none. A save that only repeats the same text and adds an entity or a typed
claim still links the copy as above, and the trust tiers still apply: a fact
from outside never ends one an agent saved.

The same rule holds for a page write that changes or drops rows of the
`## Facts` table while marked `inferred` or `tool_output`, and for the nightly
consolidation, which dates no end for a fact from a later one that may not end it.

#### remember entity attribution fields (additive)

Optional response fields; clients must ignore any they do not know.

- `entity_inferred: "mention"` — `entity` was omitted and `entity_slug` was
  inferred from an exact mention. The stored fact's context reads
  `entity inferred from mention`.
- `warnings: string[]` — present only on an unattributed save
  (`entity_slug: null`): `NO_ENTITY` (no entity given or inferred) or
  `ENTITY_LINK_FAILED` (an inferred entity passed every scope and readability
  check but could not be linked, e.g. its facts fence is malformed). A remote
  caller is never told about an entity it cannot read: that case is `NO_ENTITY`.
- `hint: string` — present with `warnings`; names the `entity` input.

#### remember: where the fact landed (additive)

Optional response fields; clients must ignore any they do not know.

- `page: string`: the page whose `## Facts` table now holds the fact. It is
  absent when the fact is on no page: an `entity` slug that has no page, a page
  a connector writes, or a fact with no entity on a source that cannot hold
  `memory/unattributed`.
  `remember` never creates an entity page.
- `visibility`: `world` or `private`, as saved.
- `persistence: { mode }`: `filesystem` when the write changed a page file,
  `database` when it changed the database alone.
- `write_through: { written, skipped? }`: `skipped` says why no file was
  written. `entity_page_missing`: the source has a checkout, but the entity
  has no page to take the fact. `no_repo_configured`: the source has no
  checkout, so the database is its record. `disabled_by_config` and
  `subagent_sandbox`: write-through is off for the brain or for this caller.
  `connector_page`: the entity is a page a connector writes (see below).
  `held_for: string`: on a source whose pages are canonical in Git, the
  entity a fact was saved for while it has no page; the fact is a row of a
  holding page (`page`) whose `entity` column names it, until maintenance
  moves it into the entity's page. The holding page is `memory/unattributed`,
  or for an entity under a folder access rule its folder's
  `<folder>/memory/unattributed`; under a database-only folder that page has
  no file (`persistence.mode` `database`, `skipped: db_only`).

- `database_only: true` and `note: string`: the fact is in the database and in
  no file, on purpose. `note` says why, that rebuilding the brain from its files
  would lose the fact, and that a database backup keeps it; relay it to the
  user. Sent when `entity` is a page a connector writes (Google, GitHub,
  meetings, Slack, iMessage, Apple Contacts, published works): gbrain adds no
  fact to such a page's `## Facts` table. `entity_slug` still names the page,
  and `recall`, `forget` and `replaces` work as for any fact.

A fact saved for an entity with no page is stored and recalled like any
other. If the call sets no `visibility` and the caller can read a page
about the entity in another source that is private or limited to some people, the fact is saved private and a
`private_page_elsewhere` notice says how to save it on that page (`source_id`)
or for everyone (`visibility: "world"`). Where the source's pages are in Git, the reply also carries one
`entity_page_missing` notice per entity per session. While the fact is in the
database only, the notice's step is `next: ask_user`: its `user_message` says
the fact is saved in the database only and asks whether to create a page for
the entity, and its fix is the `put_page` call to make once the user agrees.
When the fact is held in Git (`write_through.held_for`), the notice only says
where it is and that it moves once the page exists; it has no fix. Once the
page exists, the next maintenance cycle writes the facts saved under its slug
into its Facts table and file; facts saved under a bare name move with
`gbrain repair facts-rehome`, after the user agrees. An `entity` slug that a
page was renamed away from, and that no other page ever had, names that page, so
`entity_slug` and `page` in the reply carry its current slug. A
bare name that used to be a page's name is not resolved to it: the fact keeps
the name, and the notice names the page and asks whether the fact is about it.
A brain with no Git repository gets no such notice.

#### remember items: several facts in one call (additive)

`items` (1 to 20) replaces `fact` for a batch, typically right before
context compaction. Each item is a fact string or an object with `fact` plus
optional `entity`, `kind`, `ttl`, `visibility`, `provenance`,
`content_origin`, `valid_from`, `infer_entity` and `replaces`; each but
`replaces` is also a top-level default for items that omit it, so top-level `provenance` is optional when every item carries its own. `replaces` names one
fact, so it goes on its item; passing both `fact` and `items`, or a top-level
`replaces` with `items`, is `invalid_params`.

Every item is validated before any is written: one invalid item refuses the
whole call with `items[<i>]` in the message. Each item is then saved as its own
write with a child `request_id` derived from the call's `request_id` (as sent, so an
older server's batch replays to the same receipts) and the item index, so a replay repeats each child's outcome and
writes nothing twice.

Response: `{ protocol_version, request_id, client_request_id?, items[], saved, failed, partial,
hints?, next? }`. Each `items[]` entry is a compact receipt `{ index,
request_id, status, id?, entity_slug?, page?, visibility?, persistence?, write_through?, superseded_fact_id?, contested?, held?, gate?, secrets_redacted?, warnings?, valid_until?, state? }`
(`state` and `retry_after_ms` only when the write is not yet committed), or
`{ index, request_id, status: "failed", error: { code, message, suggestion? } }`. Per-item hints
appear once in `hints`. `partial: true`: some saved; resend
only the failed ones with a new `request_id`. Any failed item adds `status: "error"` (CLI exit 1,
MCP `isError`); if all were refused unaccepted, it fails with the first item's error.

### entity(name) — read, zero LLM, p99 < 100ms

One known person/company/project card. NEVER errors on a miss.

Resolution (frozen precedence): alias > exact slug > exact title > slug-suffix.
A derived alias (a title subject such as `X` in `CRM record: X`, or a code the
page declares) never answers for another live page's exact title. When
multiple pages share an exact title, linkable entity types (the source pack's
entity types, at least `person`, `company`, `organization`, `entity`) outrank
note/conversation containers;
most-recently-touched breaks ties within the same match shape. A non-entity
exact-title page remains a valid fallback. Multi-hit ⇒ best match's card +
runners-up in `suggestions`. Miss ⇒ `found: false` + keyword near-misses with
`create_safety` hints. A miss is an answer only when every lookup read ran: when
a page-lookup read fails (the alias, exact title / slug, alias-hydrate or name-variant read, or a name-variant
candidate's retirement or redirect-target read),
the call still answers (`found: false` with whatever the other reads found, or
the best hit they found) and is marked degraded with the stage
`entity_lookup_failed` (reason `timeout` or `provider_error`) in
`_meta.retrieval.degraded`, so MCP carries `_meta.degraded` and the
`[gbrain degraded: entity_lookup_failed]` text block and the CLI carries a
`degraded` key (`--json`) or the same line on stderr. Exit code stays 0, as for
every degraded result; `GBRAIN_FAIL_ON_EMPTY=1` does not turn a failed lookup
into `no_results`, also under `GBRAIN_ENFORCED_MEMBER`. A failed lookup is never "the entity does not exist": retry
or run `gbrain doctor`. A brain without the `page_aliases` table (before its
migration) is not degraded: the alias arm is empty by design. An engine that
refuses raw reads ends the call on its typed `engine_capability_missing`
refusal instead.

Response: `{ protocol_version, found, latency_ms, card?, suggestions? }`.
Card: `{ entity{slug,title,type}, aka[], summary, last_touched{updated_at,
last_retrieved_at, last_timeline_date}, open_threads[], edges[],
backlink_count, active_fact_count }`.

- `summary` passes the same privacy fences as `get_page` (takes + private
  facts stripped); remote callers never see private facts in the card.

#### entity names: several lookups in one call (additive)

`names` (1 to 50 strings) replaces `name` to resolve a list of names, codes or
aliases at once; passing both, none or more than 50 is `invalid_params`. Each
name resolves exactly as `name` does (same precedence, private pages hidden
from remote callers), duplicates once, in first-seen order.

Response: `{ protocol_version, latency_ms, results[], found, missing }`. Each
row is `{ name, found: true, slug, title, type, aka[], lead, siblings? }` or
`{ name, found: false, suggestions? }` (up to 3 `{slug, title}`). `lead` is the
page's opening prose, up to 200 characters (headings, table rows, private
fences and secrets removed); `siblings` lists the identity siblings with their
own `slug`, `title`, `type`, `aka` and `lead`. Rows carry no facts or open
threads: call `entity` with `name` for the full card.

#### entity names reference fields and records (additive)

Every found row and each of its `siblings` carries `referenced_by_count` (the
full card's count, every link source) and a row-level `next`, `{ tool: "entity",
arguments: { name: <slug>, include_meta: true } }` on remote MCP (without
`include_meta` locally), the call that returns that page's full card,
under `entity.names_references` (default on; `false` drops both). When
`entity.record_types` names page types (empty by default, so records are off),
each found row and sibling also carries `records[]` (below). The found page and
each sibling get their own count and records, side by side, never merged. When
a row carries either field, the source's `mention_index` coverage notice rides
the response as on the full card.

#### entity records: record types enrolled by config (additive)

`entity.record_types` is a comma-separated list of canonical page types that
count as records (a stored alias is read as its pack type). When it names
types, `entity` names rows and siblings, the full card (`card.records`, and
`records` on each `identity_siblings.pages[]` entry) and `context_pack` cards
list the referring pages of those types:

- `records[]`: one group per type with at least one record, `{ canonical_type,
  total, rows[], capped?, next? }`, groups ordered by their newest row. An
  enrolled entity with no records has `records: []`.
- A row is exactly `{ slug, title, date, date_source, page_status?, amends?,
  supersedes? }`. `date` is the page's own date (`COALESCE(effective_date,
  updated_at)`, `date_source` says which), not when its terms take effect.
  `page_status` is the page's own frontmatter `status` when it is a string of
  at most 40 characters (search rows carry the same value as raw `status`; link
  rows' temporal relationship `status` is a different field). `amends[]` is
  `{ slug, since? }` per page this one amends through an `amends` link, `since`
  only when the link records a terms-start date (frontmatter `amends: [{ name,
  since }]`); `supersedes[]` is `{ slug }` per page this one replaces as a
  whole. Each list holds at most 5 entries; absent fields mean nothing is
  recorded.
- Rows are newest page date first. The order never says which record governs:
  compare `amends[].since` and the documents themselves with the date asked
  about. No validity status is computed.
- Bounded: 5 rows per page (all of them when it has 5 or fewer), 24 per call,
  allotted in input order, a page repeated in the call counted once. A group
  with `rows.length < total` carries `capped` (`per_page`, or `per_call` when
  earlier entities took the call's rows, including a group with no rows) and
  `next`, `{ tool: "get_backlinks", arguments: { slug, source_id, type, group:
  "page", limit, cursor? } }`, which returns exactly the remaining records of
  that type (with the same `page_status` / `amends` / `supersedes` fields);
  on a verbs-only connection it carries `requires_surface: "starter"`.
- Records use the referrer read's visibility: an untrusted caller never sees a
  private, derived-private or quarantined referrer, a link whose origin page is
  private, an `amends` target it cannot read, or a `since` whose only evidence
  is private.
- Unavailable is not empty: when the count or records read fails or misses its
  2-second deadline, the row carries `references_unavailable: "deadline" |
  "read_failed"` instead of the fields, and one `[gbrain notice
  references_unavailable]` (degraded) block rides the response. The full
  card's `referenced_by` follows the same rule. An enrolled type that neither
  the schema pack declares nor any page uses adds a `record_types_undeclared`
  info notice.

Check which pages count as records without calling an agent: `gbrain config
get entity.record_types`, then `get_backlinks {slug, type: <record type>,
group: "page"}` or `list_pages {type: <record type>}`.

#### entity references and coverage (additive)

The `entity` verb adds three optional card fields (ambient callers,
`context_pack` and `delta`, do not compute them; `context_pack` adds only the
record view, below):

- `referenced_by_count` — distinct pages with any inbound link to the entity,
  every link source included (`backlink_count` keeps excluding mentions).
- `referenced_by[]` (omitted by default on lean remote MCP; pass `include_meta: true`, and likewise for complete non-degraded `coverage`, `aka_sources`, `alias_guidance`, `identity_excerpt`, and edge `context`) — those pages grouped by pack-canonical type:
  `{ canonical_type, total, rows[], next? }`, groups ordered by their newest
  row. Each row: `{ slug, title, type, canonical_type, date, date_source,
  preview }`; `date` is `COALESCE(effective_date, updated_at)`, rows newest
  first, at most 10 per group and 50 per card. `preview` is the first 160
  characters of body text with private fences stripped; it is not evidence.
  A truncated group's `next` is `{ tool: "get_backlinks", arguments: { slug,
  source_id, type, group: "page", limit, cursor } }` and returns exactly the
  rest of the group; on a verbs-only connection it carries
  `requires_surface: "starter"`.
- `coverage` — `{ state, pending_pages, last_pass_at, degraded? }` with
  `state` one of `complete`, `pending`, `disabled`, `type_not_linkable`,
  `failed`. A miss carries `coverage` at the top level (degraded/incomplete by default on lean remote MCP; pass `include_meta: true` for complete). Any state but
  `complete` sets `degraded: true` and adds a `[gbrain notice mention_index]`
  block. Coverage means recognized names within the caller's source.
- `open_threads` (best-effort in v1): active commitment-kind facts + timeline
  entries from the last 90 days, capped at 3. `recorded_at` (additive) is when the
  fact or entry was saved; `date` is the day it happened.

#### entity identity fields (additive)

The `entity` verb also adds: `aka_sources[]` (`{ origin, slug }` per `aka`
entry; `aka` is unchanged and never claims completeness); `identity_siblings`
(`{ pages[{ slug, title, type, aka[] }], capped }`: same subject under another
title prefix, shown, never merged; more than 3 is `capped` with an
`identity_siblings_capped` notice); `identity_excerpt[]` (`{ slug, line }`,
verbatim name-like lines from the remote-sanitized body, 600 characters per
page and 1,200 per card, `identity_excerpt_omitted[]`); `alias_guidance`
(`{ text, requires_surface? }`). `recent_facts[]` (`{ id, fact, kind, valid_from, entity_slug? }`, the 5 newest active saved facts, also those saved under an identity sibling or the bare subject slug, which carry that `entity_slug`); `active_fact_count` and `recall {entity}` cover the same slugs.

#### entity source resolution and `source_id` (additive)

Without `source_id`, `name` and each of `names` resolve across every source
the caller can read: the home source first (the connection's source, or the
ambient GBRAIN_SOURCE / .gbrain-source binding), then the other readable
sources sorted by id, so one brain always resolves a name the same way. The
first source with a hit owns the card, and every read behind it (aliases,
facts, edges, references, identity) uses that source; sources outside the
caller's grant are never read and look like a miss. A remote `__all__` names
no source and still resolves nothing.

`source_id` (one readable source) pins the lookup. A pin outside the grant,
for a removed source or with a malformed id is refused with recall's selector
errors: `scope_denied`, `not_found`, `invalid_params`. `prefer_source_id`
reorders the walk without narrowing it (thin clients send their
.gbrain-source there). When the ambient binding's source has no match, a
`source_binding_narrowed` notice names where each name resolved.
The starter MCP tool list does not advertise `source_id`, `prefer_source_id`
or `context_pack`'s `entity_refs` (it keeps the list inside its size budget);
the full surface does, and every surface accepts them.

Every card carries `card.entity.source_id`, every `names` row `source_id`,
and each suggestion its `source_id`: `(source_id, slug)` is the entity's
identity, and two pages sharing a slug in two sources are two entities. A
row's `next` names `source_id` when `source_id` was pinned or the page is outside the home source.

#### entity open_threads loop backing (additive)

On brains running the open-loop engine, `open_threads` entries may
additionally be DERIVED from `open_loops` rows (they rank ahead of raw
commitment facts under the same cap; a loop-projected fact is never
duplicated as a second entry). This is the sanctioned implementation-defined
derivation of the frozen surface: such entries keep `kind: 'commitment'`
(the frozen enum is unchanged) even for unanswered-thread and
pending-decision loops — the ADDITIVE-FOREVER optional fields disambiguate:

- `direction` — `owed_by_me` / `owed_to_me` (commitments), `my_turn`
  (unanswered inbound: the owner owes a reply), `their_turn` (unanswered
  outbound: the owner is waiting on them).
- `due` — ISO due date when known, else null.
- `counterparty` — the person slug the loop groups under.
- `status` — loop status (always `open` on cards).
- `loop_id` — the open_loops row id (`loops_close` takes it).

All five are absent on threads not backed by a loop row and on servers that
do not implement them; a server that omits them still certifies. Same propagation to the
per-entity cards and top-level `open_threads` of `context_pack`. Loop rows carry
no visibility or source grant of their own, so only the trusted local caller's
cards derive threads from them (`entity`, and `context_pack` / `delta` with
`include_private`); a remote caller's card has no loop-backed entries.
- `edges`: top ~10 typed edges, mentions excluded, out-edges first, live relationships first. Additive fields: `status` (`live`, `ended`, `ended_unknown_date`, `event`, …), `since` / `until` (latest stint). `relationship_note` (additive) summarizes current and ended relationships and flags a summary that still names an ended one ([temporal edges](../guides/temporal-edges.md)).
- The p99 < 100ms promise is op-layer latency (transport excluded), CI-gated
  on a 20K-page corpus. 200K validation recipe below.

### synthesize(question, since?, until?) — read, EXPENSIVE

`[EXPENSIVE / SLOW — makes LLM calls, seconds-to-minutes latency, costs
money]` — the deliberately-priced slow verb. Prefer `recall`/`entity` for
lookups; use synthesize only when the answer requires combining evidence
across pages.

Response: `{ answer, sources[], gaps[], cost{model, input_tokens,
output_tokens, usd_estimate}, protocol_version }`.

- The `cost` block is a BEST-EFFORT AGGREGATE (retries/multi-call flows sum;
  cache hits may undercount; token fields are `null` when a provider returns
  no accounting). Honest signal, not an invoice.
- It is a model call of gbrain's own, paid by the key gbrain is configured
  with, on top of what the calling agent spends: about $0.07 to $0.12 a call in
  nine questions over long chats (Claude Opus 5.5, December 2026). An agent's own
  cost total, Claude Code's included, does not contain it; read `cost`.
- No LLM configured ⇒ the protocol error `unavailable` with a fix — never a
  fake answer.

#### synthesize quote check (additive)

Unless the brain owner turns it off (`think.quote_verify false`; on by default),
every quoted span in a synthesized `answer` is grounded against the evidence
the answer was composed from (the same page excerpts, takes and graph lines,
no refetch). An exact match stays; a normalized or near match is replaced with
the evidence's own words; a quote found in no evidence loses its quotation
marks and gains `[unverified]`, and the response warns `QUOTE_NOT_IN_EVIDENCE`.
When the answer contained quotes, the response adds `answer_raw` (as written),
`quote_check: { grounded, repaired, unverified }` and `unverified_quotes:
[{ text, reason }]`. Present `answer`, not `answer_raw`, to the user.
The check is measured not to over-flag: in its held-out run 1.6% of supported
quotes were wrongly marked (95% upper bound 3.6%). How often it catches a
made-up quote has not been measured yet, so a quote it leaves in place is
grounded text it found, not a guarantee against fabrication.

#### synthesize compose status (additive)

Every response additionally carries four ADDITIVE-FOREVER fields (optional;
a server that omits them still certifies):

- `synthesis_status` — how `answer` was produced: `ok` (LLM synthesis) or
  `extractive_fallback` (the LLM compose step failed but retrieval succeeded —
  `answer` is an extractive digest quoting ONLY retrieved pages, `sources`
  cite the digested pages). The remaining enum values (`empty_answer`,
  `not_json`, `output_truncated`, `no_llm`, `model_unusable`, `llm_error`)
  name compose-failure states a non-verb `think` surface may report; the verb
  converts them to the fallback or a typed error and never emits them itself.
- `pages_gathered` / `takes_gathered` — retrieval counts behind the answer.
- `warnings` — machine-stable pipeline warning codes (e.g.
  `LLM_OUTPUT_NOT_JSON`, `LLM_OUTPUT_TRUNCATED`, `SYNTHESIS_EMPTY_ANSWER`,
  `LLM_CALL_FAILED: <class>` where `<class>` is one of the closed set
  `timeout` | `rate_limited` | `network` | `provider_error` — raw provider
  detail never rides the wire, `MODEL_NOT_USABLE:<reason>`).

Precedence (frozen): compose failure + NON-EMPTY gather ⇒
`extractive_fallback` — the digest is composed exclusively from gathered
pages, never fabricated. Compose failure + EMPTY gather ⇒ the protocol error
`unavailable` with message `retrieved 0 pages; compose failed: <warning-code>`
(an empty gather NEVER produces an answer). Provider/transport failures at
call time (429 / timeout / 5xx / network) are caught into `llm_error` and
follow the same precedence. No LLM configured stays the `unavailable`
configure-and-retry error regardless of gather — an extractive digest would
mask the misconfiguration forever. Refusals parse as `not_json` (coarse on
purpose, no dedicated status); a `max_tokens`-cut envelope parses as
`output_truncated` (warning `LLM_OUTPUT_TRUNCATED`) so a too-small output
budget is distinguishable from malformed model output.

#### synthesize evidence budget and provenance (additive, #5461)

The pages the model reads are excerpts, not whole pages. Each gathered page
gets `min(ceiling, floor(total / pages_gathered))` characters, never fewer
than 600, with `total` from `think.pages_budget_chars` (4 000-200 000,
default 12 000) and `ceiling` from `think.excerpt_ceiling_chars`
(600-200 000, default 2 400), both set with `gbrain config set` on the brain
host (the verb surface stays frozen: no new parameter). The total is a SOFT
bound: the 600-character floor wins, so 40 pages at the default read 24 000
characters. Raising the total alone never delivers whole pages while the
ceiling holds, and even with both raised the unit shown is the gathered
chunk or compiled text, so full pages are not promised. A value outside its
range is refused at set time; a stored bad value is ignored for the call,
the default applies and `warnings` carries
`THINK_BUDGET_CONFIG_IGNORED:<key>`. Conversation-type pages (meetings,
chats, transcripts) travel through evidence delivery instead, under
`think.return_unit` and its token budget; the character budget does not
apply to them.

Two optional response fields report what happened:

- `evidence_truncated: boolean` — true when at least one gathered page
  reached the model in part (an excerpt cut at either end, or a delivered
  block cut to its window). False means every gathered unit was shown whole.
- `citations: [{ slug, source_id, row_num }]` — `sources[]` with
  provenance, same order and length: `source_id` is the source the cited
  page was gathered from (the highest-ranked gathered page with that slug);
  `null` when the model cited a slug outside the gather (the response also
  warns `CITATION_NOT_IN_GATHER:<slug>`). `sources: string[]` is unchanged.

#### Answer feedback fields (additive)

`recall` (when its `query` arm searched pages on the hybrid path) and
`synthesize` add `answer_id` (`ans_…`) and `feedback: { rateable: true, how_to_rate? }`
when the caller may change this brain's shared ranking and retrieval feedback is
on. Callers that cannot rate see no new fields. Pass the id to the `rate_answer`
operation to rate how useful the answer's evidence was; see
[retrieval feedback](../guides/retrieval-feedback.md).

### forget(fact_id | id, reason?, request_id?) — write

Expire a fact by its opaque string `fact_id` (alias `id`, from `remember` or
`recall.facts[].fact_id` — never a page slug). Idempotent: re-forgetting an
already-expired fact returns `expired: false` (success); unknown id ⇒
`not_found`. Facts are expired with an audit trail, never deleted.

Response: `{ id, expired, reason, protocol_version }`, plus `also_expired` when
other facts ended with it.

A forget withdraws the sentence, so every active fact about the same entity
with that text (letter case and sentence punctuation aside) ends too, whatever
its date or number, and the sentence cannot be saved again. `also_expired`
(strings, up to 100) names those facts. To correct one month of a series and
keep the others, send the corrected fact with `replaces` instead of
forgetting it; to drop one, save the others again in new words.

A fact saved without an entity withdraws its claim under every entity. When the
same claim is active on entity-linked facts (same source and visibility),
forgetting the unlinked fact is refused with `invalid_params`, message prefix
`claim_linked:`, naming those facts, and nothing changes. The `suggestion`
says to keep them, or to forget them first to withdraw the claim everywhere.
A forget never withdraws an active fact the caller cannot read; when one
would be reached, the refusal keeps the `claim_linked:` prefix and names no fact.
In gbrain, a credential bound to one member withdraws only facts on its own
member page, and a shared fact about itself (another fact it reads is refused
naming the brain host); the brain owner's own credential also withdraws a shared fact it reads, and any
other fact it reads on a page that credential can write, such as a page whose
`readable_by` names the owner.

#### forget publishes like a page write (additive note)

In gbrain, a forget is a write of the pages that carry the claim: each row is
struck (`~~claim~~`, a `valid_until` date and `forgotten: <reason>`) and every
such file is published, in one commit, before the withdrawal commits. It is
admitted and published like `remember`, so when the source's writer cannot
publish yet the call returns the pending-write error with a receipt, and the
fact stays recallable until the withdrawal publishes. The response shape is
unchanged.

#### forget and purge (additive note)

`forget` keeps this contract: it expires, never deletes. Removing a claim's
text from live stores is a separate owner-only operation, `purge_fact` (CLI:
`gbrain forget <id> --purge` on the brain host), which is not a memory verb and
is never callable over MCP; a remote call gets `trusted_local_only` with the
command for the user. See [expire versus purge](../guides/memory-boundaries.md#purge).

#### forget similar_active and semantic_review (additive)

`semantic_review` (boolean, default `true`): `false` keeps this claim out of
the overnight rewording review, so its text is never sent to a decision
provider for comparison.

The response carries `similar_active`: `{ state, candidates, semantic_review,
next }`. `state` is `checked`, `not_checked_no_embedding` or
`not_checked_pending`. `candidates` lists up to five other active facts about
the same entity, with the same visibility (world only for remote callers
other than the brain owner),
whose embedding is at cosine 0.80 or higher to the withdrawn claim, as
`{ fact_id, similarity }` (no stored text; zero model calls). `semantic_review`
is `scheduled`, `off`, `unavailable` or `opted_out`; `next` tells the agent
what to do. Similarity is not sameness: show the candidates to the user and
forget one only when the user confirms it restates the withdrawn claim. An
empty list means no close match was found, not that every rewording is gone.

#### Durable write receipts (additive)

Write receipts distinguish accepted work from committed memory. Their public
shape is `{request_id, client_request_id?, state, retry_after_ms, revision?, outcome?, persistence?,
compacted?, created_at?, updated_at?, diagnostic?}`. States are `queued`, `running`,
`recovering`, `committed`, `conflict`, `failed`, and `cancelled`. Terminal
receipts have `retry_after_ms: null`. `persistence.mode` distinguishes a
filesystem-backed write from an intentional database-only write; Git progress
does not change the meaning of committed memory.

Nonterminal receipts may include `diagnostic: {age_ms, assessment, reason,
next_action, observed_at?}`. `assessment` is `pending`, `blocked`, or `stalled`;
`reason` uses a closed allowlist, and `next_action` is `poll` or `inspect_owner`.
Age measures time since acceptance, not time since the last lease renewal.
`observed_at` is omitted when fresh dependency evidence is unavailable. These
fields are advisory, not proof of owner death or permission to repair. Honor
`retry_after_ms`, retain the original request ID, and inspect the existing owner
before replay when advised. Older servers may omit `diagnostic` entirely.

A pending write is a protocol `unavailable` error with a populated suggestion,
`protocol_version: 1`, and optional `write_request` and `write_error` fields.
It never returns a success `status` or `expired` value. `write_error` carries
the detailed concurrency reason without changing the frozen protocol error
enum. Its values branch three ways on revisions: `revision_required` (the page
exists and the write named no `expected_revision`: read it and resend),
`revision_conflict` (the named revision is stale: re-read and merge) and
`revision_backfill_pending` (resume the revision backfill). A committed receipt
retains the original memory-verb success fields.
Compaction may remove diagnostics, but must preserve those frozen result fields.

The optional caller-chosen `request_id` identifies one write intent; reuse it
only to retry the same write. Any id of 1 to 128 printable ASCII characters
(0x21 to 0x7E, no spaces) is accepted. A UUID is used as is (lowercased); any
other id maps to a deterministic UUIDv5 under one fixed gbrain namespace, so
`request_id` in every response stays a UUID and the id the caller sent comes
back as `client_request_id`, which is kept for the life of the receipt. The
receipt helpers find a write by either id. Retry the same verb with the original
arguments and the same ID to recover its outcome, including on the verbs-only
surface. A terminal request is never executed again. Corrected input requires a
new ID: reusing an id for a different write is refused with
`idempotency_conflict` ("this request_id was used for a different write; send a
new one or omit it"), which `remember` reports as `invalid_params` with
`write_error: "idempotency_conflict"`. Clients that lose a response
without retaining its request ID cannot assume that retrying content is an
exactly-once write. A receipt never contains queued content, recovery paths or
execution credentials.

The starter/full helpers `get_write_request`, `list_write_requests`, and
`cancel_write_request` require write scope and explicit current operation
permission. Existing operation snapshots are not widened by an upgrade.
Helpers expose only the caller's currently authorized receipts; a foreign,
missing, or no-longer-accessible UUID has the same `not_found` response. Their
absence from a verb-only or agent-only grant does not prevent same-verb replay.
See [concurrent writes](../guides/concurrent-writes.md) for exact read guarantees,
bounded retention, ownership transfer, and the explicit regrant procedure.

For `forget`, a committed source- and visibility-scoped withdrawal is the
durable memory outcome. Its filesystem mirror may remain pending; stale
source imports must still respect the withdrawal.

<a id="cli-exit-status-for-writes"></a>
#### CLI exit status for writes (additive)

On the CLI, exit 0 means the write committed. A write that was admitted but
has not committed when the wait ends exits **10** and prints its receipt (in
full with `--json`, plus `poll_command`). It may still commit: poll it, or
repeat the same command with the same `--request-id`. Exit 10 is distinct
from 75, which `gbrain upgrade` reads as "another migration runner holds the
lock".

| Exit | Meaning |
| --- | --- |
| 0 | Committed (or pending with `--accept-pending`). |
| 10 | Accepted, still pending; the receipt names the request. Also with `--accept-pending` when the receipt carries `diagnostic.owner` (reason `owner_unavailable`): the owner host runs no consumer and has been quiet past the stale window, so the write will not commit on its own ([stale owner](../guides/troubleshooting.md#owner-host-stale)). |
| 1 | Not committed: a terminal failure (`conflict`, `failed`, `cancelled`), a refusal before admission (for example "the persistence owner is closing", even with `--accept-pending`), or a lost response whose submission state is unknown (`submission_status: "unknown"`, no receipt). |

The verdict keys on an admitted, non-terminal receipt, never on an error code
alone. `--accept-pending` maps pending to exit 0 for hooks and cron;
`GBRAIN_ACCEPT_PENDING=1` is its environment equivalent and
`--no-accept-pending` overrides it (flag beats environment).

The CLI waits up to 30 s for the commit (agents keep 5 s; a connector sync
waiting for a retained publication to recover keeps 5 s unless one of the
settings below is set). Precedence:
`--wait <seconds>` (0 to 600) > `GBRAIN_WRITE_WAIT_MS` > the file-plane
`persistence.write_wait_ms` (`gbrain config set persistence.write_wait_ms
45000`) > 30 s. The wait reaches a resident owner with each request, and over
a thin client or an older owner the CLI replays the same request ID until the
wait is spent. Each exchange's transport deadline is the wait plus 15 s of
admission headroom, so a slow commit exits 10 with a receipt, not with an
unknown submission. `--timeout` bounds one exchange: with a shorter
`--timeout` the owner is asked to stop waiting early enough to return the
receipt, but a remote server's own 5 s wait cannot be shortened, so keep
`--timeout` above it.

```bash
gbrain put notes/example --request-id 7f3c0e9a-0000-4000-8000-000000000001 < page.md
echo $?   # 10: accepted, not yet committed
gbrain call get_write_request '{"request_id":"7f3c0e9a-0000-4000-8000-000000000001"}'
gbrain put notes/example --request-id 7f3c0e9a-0000-4000-8000-000000000001 --wait 60 < page.md   # 0 once committed
```

<a id="partial-page-edits-edit_page"></a>
#### Partial page edits: edit_page (additive)

`edit_page {slug, expected_revision?, edits?: [{old_text, new_text, expect_matches?}], section?: {heading, mode, content, occurrence?, create_if_missing?}, request_id?}`
changes part of an existing page without resending it; agents should prefer it
over `put_page` for small changes. Pass either `edits` or `section` (mutually
exclusive) with `expected_revision` from `get_page`. Each `edits[]` item
replaces `old_text` (non-empty) with `new_text`; 1 to 50 edits apply in order,
each against the text the previous edit produced, and all publish together or
none do. By default each `old_text` must match exactly once; setting
`expect_matches` (1 to 100, callable on starter via the reviewed nested-param
allowance) replaces that exact non-overlapping count atomically and stops
scanning at `expect_matches + 1`. Passing `section` edits one Markdown ATX
heading section (`mode`: `replace`, `append`, or `prepend`) using the same
heading scanner as `get_page section:` (case-insensitive, code-fence aware,
stopping at `<!-- timeline -->`). Duplicate headings require explicit 1-based
`occurrence`; `create_if_missing: true` appends a new `## <heading>` at the end
of `compiled_truth` before `<!-- timeline -->`. Protected takes and facts
sections never match in `edits`, and a `section` target containing a takes or
facts fence refuses with `protected_fence_in_section`; remote callers match
against their sanitized view, so private facts and non-world takes are never
matched, echoed or diffed. The write goes through the same receipts, revision check,
fences, write-through and grants as `put_page`, with revision-bound editing
semantics: removing a materialized timeline bullet removes its timeline row.
A `<REDACTED:pattern>` in the new text stands for the secret the page holds
there: the secret stays, the receipt says so in `secrets_kept`, and a
placeholder that fits more than one is refused with nothing saved
([placeholders in saved text](../guides/write-refusals.md#placeholders-in-saved-text)).

To add text under a heading, omit `expected_revision`: a `section` with `mode`
`append` or `prepend` and no `occurrence` adds to the page as it is when the
write lands. Agents that add at the same moment, to one section or to several,
all keep their text; nothing is replaced. Such a call needs a `request_id`
(repeating it adds once) and, when the connection reads several sources, a
`source_id`. A missing heading is refused with the page's headings, unless
`create_if_missing: true`. Every other edit still needs `expected_revision`.

```json
→ edit_page {"slug": "projects/example", "source_id": "default", "request_id": "c41d…",
             "section": {"heading": "Status", "mode": "append", "content": "- Tests are green"}}
```

Success returns the committed receipt with the new `revision` and `diff`, a
unified diff of your view capped at 8 KB (`diff_truncated: true` when cut).
On a large page only the changed region is diffed; when that region is over
4 million old-by-new line pairs the diff is one hunk replacing it whole and
the receipt says `diff_coarse: true`.
A page below the connection's read floor (`gbrain auth create --min-trust`,
`trust.read_policy filter`) takes only a section append or prepend without
`expected_revision`; the receipt says that it was saved and
`diff_withheld: true`, without a line, date or type of the page, and a refusal
lists no headings. Every other edit of it answers `page_not_found`, as
`get_page` does, also when the connection wrote the page itself.
Refusals name the edit and never include protected text:

| Error | `detail` | Fix |
| --- | --- | --- |
| `edit_no_match` | `edit_index=<i> match_count=0` | Copy `old_text` exactly from the current content, remembering earlier edits in the call. |
| `edit_ambiguous_match` | `edit_index=<i> match_count=<n>` | Quote more surrounding text. |
| `edit_protected_span` | `edit_index=<i>` | The text touches a takes or facts section; use the scoped operations. |
| `protected_fence_in_section` | `heading=<json>` | The target section contains a protected takes or facts fence; use `edits` outside the fence or `remember`/`forget`/`takes_*`. |
| `edit_invalid` | `edit_index=<i>` when one edit is malformed | Pass 1 to 50 `{old_text, new_text}` objects with non-empty `old_text`. |
| `revision_conflict` | `current_revision=<uuid>` | Read the page again, rebuild the edits, resend. |
| `revision_required` | — | The page exists and the call named no `expected_revision` (`put_page`; additive since #5385, formerly reported as `revision_conflict`). Read the page, then resend with its revision, or `force: true` for an intentional overwrite. |

```json
→ get_page {"slug": "projects/example", "include_content": true}
← {"revision": "5d1c…", "content": "---\ntitle: Example\n---\n\n- Status: draft\n…"}
→ edit_page {"slug": "projects/example", "expected_revision": "5d1c…",
             "edits": [{"old_text": "- Status: draft", "new_text": "- Status: shipped"}],
             "request_id": "0b6e…"}
← {"state": "committed", "request_id": "0b6e…", "revision": "9a42…",
   "diff": "--- a/projects/example.md\n+++ b/projects/example.md\n@@ -4,1 +4,1 @@\n-- Status: draft\n+- Status: shipped\n"}
→ edit_page {"slug": "projects/example", "expected_revision": "5d1c…", "edits": [...], "request_id": "a71f…"}
← {"error": "revision_conflict", "detail": "current_revision=9a42…", "suggestion": "Read get_page with include_content:true again, …"}
```

From the CLI: `gbrain call edit_page '{"slug":"projects/example","expected_revision":"…","edits":[{"old_text":"…","new_text":"…"}]}'`.

### context_pack(entities, budget_tokens?, since?, session_id?, include_private?, counterparty?, intent?) — read, zero LLM

One deterministic, budget-packed bundle for a set of standing
entities — entity cards + open threads + hot facts. Built for **session
boundaries**: call it at session start and right after compaction. Never
calls an LLM.

`entities` accepts a string array, the same array as JSON text, or a comma-separated string, capped at 8 (the response echoes the capped list); text that starts like a JSON array and isn't one of strings is refused with `invalid_params`. `budget_tokens` packs
server-side (cards first, then facts; each item costs its rendered line after the
envelope and headers are reserved, so `text` fits) and reports `budget_used`
(tokens of `text`) + `dropped_count`. `since` filters
open-thread events to those dated or saved after the cursor. **Private notes go to the brain
owner only**: a trusted-local caller (`remote === false`) gets them on every arm,
a remote caller whose credential reads as the owner gets what that credential
reads, and every other caller gets the world view. `include_private: false`, or
`context.private_notes` set to `off`, gives the world view to those two as well;
a local `include_private: true` overrides the setting, and `true` widens nothing
for a remote caller.

Response: `{ protocol_version, entities, cards[], open_threads[], facts[], entity_facts[], text,
degraded_reason?, budget_tokens?, budget_used?, dropped_count?, core?, pinned_questions?, withheld?, brief? }`. `text` is the
envelope-wrapped injectable block, rendered from the packed sets within `budget_tokens`.

When a read failed or ran out of time, or a name is past the limit of 8, one line right
after the envelope says what is missing from `text` and which call gets it, for example
`## Not loaded: saved facts (call \`recall\`); cards for 2 of 5 names (call \`entity\` with a name). GBrain may still hold them.`
Names are counted, never given. A name that was looked up and has no page isn't counted,
and neither is one whose page the caller may not see: the two always read the same. What was read but did not fit `budget_tokens` is counted in `dropped_count`. A
budget too small for the line itself gets none.

`entities` scopes cards, threads and `entity_facts`, not the hot facts (the session's recent
memory), so other facts can appear; `recall` with `entity` reads one entity
strictly. `facts[]` here and in `delta` carry `fact_id` (what `forget` takes)
and `provenance` (the stored source), never rendered into `text`.

#### context_pack for one prompt: `window`, `prior_context` (additive)

For a session hook whose harness reaches the brain over HTTP. `window` holds the
last turns as `user:` and `assistant:` lines. The answer then has the usual arrays
empty, `text` with the notes that fit the last prompt, and `session`: `owner`, `other` (another
member's connection), `unbound` (nobody's) or `off` (`context.private_notes` is off).
Only an `owner` answer carries `text`. With `include_private: false` nobody's does, so
a hook can ask whose connection it is before it sends a prompt. `prior_context` is
context the session already has; notes in it aren't repeated.

#### context_pack sources: `source_id`, `entity_refs` (additive)

`entities` resolve like `entity` names: across the caller's readable sources,
home first then by id, unless `source_id` pins one (same selector errors;
`prefer_source_id` reorders only). `entity_refs`
(`[{"source_id": "wiki", "slug": "people/alice-example"}]`, inside the same cap
of 8 after `entities`) packs source-qualified entities, each read only in its
own source and checked like a pin. Every card carries `source_id`; a card
from outside the home source renders as `slug` (source <id>) in `text`, and
its newer-mention continuation names the source. Each card's activation
verdict, newer mentions, records and `page_status` come from its own source,
never from a same-slug page in another source, and cards are deduplicated by
`(source_id, slug)`. `pinned_questions` carries a published pin only when its
source and `scope_entity` match an accepted card's `(source_id, slug)`.

#### context_pack entity_facts (additive)

`entity_facts[]` holds the packed entities' own facts: up to 5 per card, newest
first, read in the card's own source with the card's visibility (world-only
unless the caller is the brain owner, under the `include_private` rule above)
and eligibility. Each
row is `{ source_id, slug, fact_id, fact, kind, entity_slug, valid_from?,
context, confidence, attributed_to, provenance, trust_tier?, origin? }`, where
`(source_id, slug)` names the card. `facts[]` is unchanged hot memory, so a
fact can appear in both arrays. `text` renders entity facts under `## Entity
facts (about the standing entities)` before hot memory, and a fact in both
renders once, there. Under `budget_tokens` entity facts pack after cards and
before hot facts, leave with a dropped card (counted in `dropped_count`), and
a hot fact already shown as an entity fact costs nothing.

#### context_pack records (additive)

When `entity.record_types` names page types, each card of the `context_pack`
pull verb (never the ambient push hook, which stays unchanged) carries
`referenced_by_count`, `records[]` (the entity records view, same row shape,
caps, continuations and visibility) and `sibling_records[]` (`{ slug, title,
referenced_by_count, records[] }` per identity sibling, side by side), or
`references_unavailable` with its degraded notice. `text` renders them last,
after newer mentions, under `## Records that reference these entities (page
date = when the page was written, newest first; …)`, one line per record:
`- <entity>: <type> <slug> "<title>" — page date <YYYY-MM-DD> (<date_source>);
status: <page_status>; amends <slug> (terms start <since>); supersedes <slug>`.
Under `budget_tokens` records pack into what cards, facts and newer mentions
left; a card whose records do not fit keeps its count. With nothing enrolled,
cards carry none of these fields, so `context_pack` still computes no
references by default. `backlink_count` keeps excluding mentions;
`referenced_by_count` counts every link source.

#### page_status on context_pack and get_backlinks rows (additive)

Under `entity.row_page_status` (default `true`), each `context_pack` card
carries `page_status` for its own page, and each `newer_mentions.rows[]` entry
for the referring page; `get_backlinks` adds it to every link row (the
referring page's status) and every `group: "page"` row. Absent when the page
has no status. A private page (for an untrusted caller) or a quarantined page
(unless the caller may read quarantined pages) shows none. `text` is unchanged:
the field rides the structured rows only. `false` removes it from these rows;
record rows (`records[]`, and a record type's `get_backlinks` continuation)
keep their `page_status` either way.

`page_status` is the page's own frontmatter `status`, copied only when it is set
to a string: trimmed, at most 40 characters (longer or non-string values are not
shown). It is never inferred from a title, subject or text, and it does not make
a page lesser evidence. The documented convention for a record that is not in
force yet is `status: draft` or `status: unsigned`; any other string is passed
through as written. Search rows carry the same frontmatter value as raw
`status` (`frontmatter->>'status'`, unbounded and untrimmed), so a search row's
`status` and a pack or backlink row's `page_status` agree whenever the value is
a string of 40 characters or fewer. A link row's `status` is the relationship's
temporal state, a different field, and the `status` input filter is unchanged.

#### context_pack core memory (additive)

`core: { text, revision, chars_used, chars_limit, pages, truncated }` carries the
always-loaded core block (owner-designated pages loaded in every session,
[core memory](../guides/core-memory.md)) when core memory is on and not empty.
`text` starts with the core block, and core tokens count inside
`budget_tokens`. `entities` may be omitted to fetch core alone.

#### context_pack brief: `counterparty`, `intent` (additive)

`counterparty` (a person or company name, or an exact page slug) asks for a
pulled brief of at most three dated items about them; `intent` (`meeting` |
`reply`, optional) labels the task. Without `counterparty` the response is
unchanged. The brief is pull, not push, and says so: `text` gains a
`## Before you start (pulled on request)` block after the core block, counted
inside `budget_tokens`, and the response gains
`brief: { delivery: "pull", intent, counterparty: { slug, display } | null,
items: [{ id, kind, date, due?, slug, source_id, text, counterparty,
confidence }], withheld_arms?, reason? }`.

A name resolves only on the alias or title arm at ≥ 0.8, to a person or company
page, never through a common word. An unresolved name returns
`reason: "counterparty_unresolved"` and no items; an invalid `intent` is
`invalid_params`. Items are open loops (`L<id>`, trusted-local callers only;
remote callers get `withheld_arms: ["loops"]`), the newest dated fact
(`F<id>`), and the counterparty page's newest dated edit (`kind: "edit"`: the
lines a revision added, `Ev<page version id>`, or a timeline entry,
`Et<timeline entry id>`), dropped when it repeats a fact or loop of the same
brief. Visibility follows the `include_private` rule above, with
private-provenance facts excluded for every caller but the brain owner; an edit's page (and a
timeline entry's event page) follows the same page rule, and facts and takes
fence rows never count as an edit. The same assembler serves
the off-by-default hook push ([push context](../guides/push-context.md)).

### delta(since?, since_slug?, cursor?, entities?, budget_tokens?, session_id?, include_private?, beliefs?) — read, zero LLM

"What changed since T" for heartbeats — pages updated after
the cursor (oldest first) + facts recorded after the cursor + open-thread
events dated or saved after the cursor. Lets a periodic wake maintain warm state in
O(changes) instead of re-deriving. Provide `since` (ISO 8601) OR a
`session_id` whose cursor carries the last wake. Delivery is **at-least-once**:
when a budget or the fetch limit drops pages, `has_more: true` is set and the
session cursor advances only to the newest DELIVERED page — the undelivered
tail surfaces on the next wake, never silently lost. Dedup is cursor-based (a
delivered page reappears only if it changes again). Same `include_private` rule
as `context_pack`. The session cursor is
keyed `(source_id, client_id, session_id)` — authenticated remote callers are
namespaced by their auth client id, auth-less remotes share the `'remote'`
sentinel, and `'local'` is RESERVED for the trusted CLI/hook lane, so a remote
harness can never read or advance the local lane's cursor.

Delivery is at-least-once **per arm**. Pages page by the keyset
`(updated_at, slug)`, facts by `(created_at, id)`, both at column (microsecond)
precision, each arm with its own cursor: a cluster sharing one timestamp (bulk
syncs stamp identical timestamps) pages deterministically, so a >fetch-limit
cluster drains across wakes instead of livelocking. **No-advance rule:** each
arm advances through the prefix it delivered and no further; an arm whose read
threw or did not finish before a deadline does not advance; neither arm
advances past `now() - 2 s` (rows from a transaction that commits later than
that lag can be passed by an empty wake; this is the documented bound).
Duplicate facts collapse to their newest row, and the facts cursor is computed
from the raw rows, so a duplicate cluster split by a budget cut loses nothing.
Stateless callers resume by passing `next_cursor.cursor` back as `cursor`
(exact, both arms); `session_id` callers get this automatically. Explicit
overrides replace whole tuples: `since` without `since_slug` reads strictly
after `since` on both arms, never with the session's stored slug.

**Legacy cursor.** `next_cursor.since` + `next_cursor.slug` (passed back as
`since` + `since_slug`) keep working and are conservative: they do not move
while any arm failed, and they stay strictly before the oldest undelivered fact
(the slug resets to `''` whenever `since` was clamped), so an older client may
re-see pages but never skips facts. A legacy caller that reaches more
undelivered facts at one timestamp than the fetch limit gets
`delta_cursor_upgrade_required` with the same call using `cursor` as its fix.

**Failure is not `has_more`.** `has_more` means more content is waiting.
`degraded_reason` lists what did not complete, comma-joined: `deadline`,
`pages`, `facts`, `threads` (only when the thread builder throws; threads are
best-effort and follow the pages' time cursor), `session_state` (the session
row could not be written; `next_cursor` is the stateless continuation). Every
degraded response carries a `delta_incomplete` notice (kind `degraded`) whose
fix retries the same call after about 30 seconds (`fix.next: wait`); on the
third consecutive incomplete wake of one session it becomes `report`. A
`budget_tokens` too small for even one waiting item gets the same notice code
with a fix naming the budget that fits. A session whose state cannot be read is
refused with `unavailable` (`reason: session_state`), never re-initialized at
now; a first wake (no row, including a garbage-collected one) gets an
`empty_retrieval` info notice explaining how to replay earlier changes.

Response: `{ protocol_version, since, pages[], facts[], threads[], text,
has_more, next_cursor: { since, slug, cursor }, cursor_arms, degraded_reason?,
budget_tokens?, budget_used?, dropped_count? }`. Each fact carries its `id` (the
replay dedupe key); `cursor_arms` reports each arm's start and next keyset.
`since` and the timestamps inside `cursor` must fall in 0001-01-01 to
9999-12-31 on the parsed UTC value (`invalid_params` otherwise). `budget_tokens` applies to pages and facts
(pages pack first, then facts) — each item costs its rendered line and the
envelope + section headers are reserved first, so `text` (rendered from the
packed sets) fits the declared budget. **Threads are never truncated**: every
open-thread event after `since` is delivered and its line is reserved ahead of
pages and facts, so `dropped_count` / `has_more` count only pages and facts.
If the envelope + headers + threads alone exceed `budget_tokens`, all threads
are still returned and `budget_used` (the token estimate of `text`) reports the
real rendered size, which then exceeds the budget. `since` is always
normalized ISO (never the raw input string). Replay recipe:
[ambient recall guide](../guides/ambient-recall.md#replay-after-a-degraded-wake).

**Belief changes (`beliefs: true`, full surface only).** Adds `beliefs`: each
belief that ended the window different from how it started, read from the
belief ledger for the same window as the wake (`since` to the wake's horizon).
`{ source_id, since, until, coverage_from, changes[], truncated, not_recorded? }`;
each change is `{ kind, slug, change, subject, before, after, before_known,
upper_bound?, cause, evidence: { event_id, recorded_at, slug, row? }, trust_tier }`.
An edit and its revert in the window report nothing. `before_known: false`
means the earlier value is unknown (no body answers at `since`), never that
it was empty; `upper_bound: true` marks a relationship end the nightly check
inferred, so it ended on or before that date. `coverage_from` is set when the
ledger starts after `since` (earlier changes are unknown, not absent), and
`not_recorded` when the source has no ledger coverage. `entities` narrows the
list to changes on or about the named slugs. Every remote caller, and a local one
without private notes, gets the world view: events that were
world-visible when recorded, on pages visible now, and takes of the holders
the caller may read (the takes surfaces' allow-list, `world` by default).
Under `budget_tokens` the belief lines pack into what pages, facts and threads
leave, and `truncated` reports a cut; `text` gains a
`## Belief changes since <since>` section. The diff is a read of the window,
not a cursor arm: it does not set `has_more` or hold a `session_id` cursor,
so lines a cut dropped are not delivered on the next wake; read them with an
explicit `since` (or `gbrain beliefs changes`). `min_trust` does not filter
it; each change carries its `trust_tier`. The
CLI twin is `gbrain beliefs changes [<entity>...] [--since 7d]`. Design:
[BELIEF_LEDGER.md section 15](../designs/BELIEF_LEDGER.md#15-w4-as-built-the-weekly-change-diff).

### Adjacent memory-settings ops (not verbs)

Three ops sit next to `remember` without joining the frozen verb set, so
`--surface verbs` does not serve them: `get_memory_settings` (read the
writeback mode and rule text), `set_memory_writeback` (admin scope plus the
operator's `mcp.publish_memory_settings` grant) and `memory_conversation_mode`
(the per-conversation "save everything from here" / "stop saving" switch, on
the starter surface). See
[Reading and changing it remotely](../guides/ambient-writeback.md#reading-and-changing-it-remotely).

## Latency classes (per verb)

Published so harness authors place calls by cost, not by learning at timeout:

| Verb | Class | Notes |
|---|---|---|
| `entity` | zero-LLM, **p99 < 100ms** | CI-gated on a 20K-page corpus (below). Safe per entity-bearing message. |
| `context_pack` | zero-LLM, sub-second | Fan-out capped at 8 entities. Session boundaries, not per-message. Push path passes a wall-clock deadline and returns a PARTIAL pack (`degraded_reason`) rather than overrun. |
| `delta` | zero-LLM, sub-second | O(changes). Heartbeats — pull path only (there is no push heartbeat); session cursors expire after 7 idle days. |
| `recall` | zero-LLM (keyword) to one embedding call (when `query` or `question` is passed; a `query` and a `question` with the same text share one) | Sub-second typical; the `query` arm adds one embedding round-trip. |
| `remember` / `forget` | write, sub-second | One durable write; `remember` adds one embedding call for dedup when a provider is configured. |
| `synthesize` | **EXPENSIVE / SLOW** | LLM calls, seconds-to-minutes, costs money. Never place on a hot or ambient path. |

## Error contract (uniform across all verbs)

```json
{ "error": "<code>", "message": "...", "suggestion": "problem + cause + fix",
  "detail": "freeform specifics", "protocol_version": 1 }
```

Codes (coarse on purpose — codes are for branching; `detail` carries the
story): `invalid_params`, `provenance_required`, `not_found`, `scope_denied`,
`unavailable` (a required dependency cannot serve: no API key, gateway down,
model refusal — configure/retry, not a server bug), `budget_unsatisfiable`
(RESERVED — schema-listed, never returned in v1), `internal`.

Every verb error carries a POPULATED `suggestion`. Specific cases: `recall` on
an empty brain returns empty arrays (success, not an error); auth/scope
failures fail closed via the standard dispatch.

## Trust boundary

Verbs are ordinary operations: they inherit fail-closed `remote` semantics,
OAuth scope enforcement (`remember`/`forget` are write-scope), and per-source
isolation on every read. Remote callers see `visibility = world` facts only.

Read verbs redact credential-shaped values in their responses with the
canonical secret scanner: a value becomes `<REDACTED:pattern>`. `recall`,
`context_pack` and `delta` redact the facts' `fact`, `context` and `source`
(`provenance`) fields for remote callers (`ctx.remote !== false`; every MCP transport,
including stdio, and thin clients) and return them as stored to the trusted
local CLI, so a remembered credential is readable only with `gbrain recall` on
the brain host. Search results, the rendered `text` and `entity` cards are
redacted for every caller. Budgets, `budget_used` and the `delta` cursor are
computed from the text each caller actually receives. See
[secret scan refusals and redaction](../guides/write-refusals.md#secret-scan-refusals-and-redaction).

## Conformance + certification

```bash
gbrain protocol conformance                                  # self-certify (stdio)
gbrain protocol conformance --target http://localhost:3131/mcp --token gbrain_xxx
gbrain protocol conformance --target "bun run src/cli.ts serve"
gbrain protocol conformance --synthesize                     # also live-call synthesize
```

Pass criteria: response SHAPE (required fields, enum validity), CONTRACT
BEHAVIOR (provenance rejected when empty; budget arithmetic consistent;
entity miss ⇒ `found:false`, not an error; private facts absent from remote
cards; idempotent forget), and ROUND-TRIP (remember → recall by entity — a
plain indexed read, deterministic). It does NOT judge ranking quality.
Entity-card cases need a seedable page (`put_page`); against verbs-only
targets they skip honestly. `--synthesize` is cost-gated: with no LLM key it
asserts the clean `unavailable` error (what CI does); with a key it spends
real tokens.

Conformance is a LIVE test that WRITES: it seeds a marker-suffixed synthetic
entity page (`people/conformance-<marker>`, when the target exposes
`put_page`) and writes/expires facts through `remember`/`forget`. At the end
of the run it forgets its remaining world fact and soft-deletes the synthetic
page using the revision tracked from its own writes (when cleanup is skipped,
pending, or fails, it prints a `Cleanup:` note with `gbrain delete`
guidance). Point it at write-capable credentials and a brain you're
comfortable running live writes against. The fixture set ships as data
(`test/fixtures/memory-verbs/cases.json`) and seeds BrainBench's
protocol-compliance arm. gbrain's CI certifies its own stdio + HTTP
transports; external certification is best-effort tooling until a second
implementation exists.

## Observability (local only)

Every verb call appends one line to
`~/.gbrain/integrations/memory-verbs/usage.jsonl` — **local JSONL only, never
uploaded**, stats-only (lock-free rotation may drop lines; POSIX O_APPEND
line-atomic, best-effort on Windows). `gbrain protocol stats [--days N]`
aggregates per-verb calls, error rate, latency, budget drops, entity hit rate,
and the measured TTHW (install → first verb call, from the
`protocol_installed_at` stamp). `gbrain doctor` carries a
`memory_verbs_usage` health line.

## 200K-page latency validation (manual recipe)

CI gates entity() p99 < 100ms on a 20K-page corpus
(`test/entity-card-perf.slow.test.ts`). To validate at 200K, edit the
constants at the top of that file (`PAGES = 200_000`, `LINKS = 1_000_000`,
`ALIASES = 300_000`, `FACTS = 400_000`) and run
`bun test test/entity-card-perf.slow.test.ts --timeout=1800000` — seeding
dominates (~minutes); the measured calls report p50/p99 + the ratio guard.
