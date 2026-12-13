# C1 Stop Map — `fd8d01899e9d78b0d4e6259aa6e2edb65dc467e3`

## TL;DR

We learned PGLite completes the C1 real-process map, including deterministic vectors and a committed post-commit links effect; Rust does not yet complete retrieval, embed sweep, MCP recall, MCP put_page, or effect draining. You should port the missing coverage behind the PR11505 search/query guards before considering any guard change, then have journal coordinate the receipt and drain/effect boundaries. No fixes are approved by this report.

The clean stack and supplied Rust addon ran through isolated real CLI processes and real MCP stdio subprocesses. PGLite completed every selected CLI and MCP behavior. Rust completes init, import, get, remember, and CLI recall, but refuses embedding, search, and query because the built engine lacks `raw_sql`; MCP also refuses search/query/recall/put_page at their named capability boundaries.

No repository files were changed during this process test. All brains and the deterministic embedding server lived under `/var/tmp/c1`; the owner brain and lock were not used. The runner used `env -i` with an explicit allowlist and no paid-provider credentials.

## Ordered next stops

1. **DECISION A — recommended:** authorize a bounded carry investigation to port the underlying retrieval/coverage capability needed by Rust search/query. Keep the PR11505 guards in place until the port proves there is no partial `last_retrieved_at` write path.
2. **DECISION B — recommended:** assign journal the receipt, post-commit effect, and drain/effect-guard coordination work. It must preserve the observed `hasRearmableTargets` refusal envelope until a typed replacement is verified.
3. Re-run the real-process map only after A/B land. No fix is approved now.

## Run contract

| Item | Value |
|---|---|
| Repository/head | `/code/c1-stacktop-probe` at `fd8d01899e9d78b0d4e6259aa6e2edb65dc467e3` |
| Addon | `rust/target/addon/gbrain_engine.linux-x64-glibc.node`, verified non-empty (81,268,264 bytes) |
| PGLite init | `gbrain init --pglite --db-only --non-interactive --json --embedding-model openai:text-embedding-3-small --embedding-dimensions 1536 --skip-embed-check` |
| Rust init | `gbrain init --rust --non-interactive --json --embedding-model openai:text-embedding-3-small --embedding-dimensions 1536 --skip-embed-check` |
| Embeddings | Local deterministic OpenAI-compatible endpoint, 1536 dimensions, no paid provider/credential |
| Imported data | Three fixture Markdown notes: rivers, mountains, kitchens |
| Transports | Actual `bun ... src/cli.ts` children and actual native MCP SDK `StdioClientTransport` children running `gbrain serve`; no `dispatchToolCall` used as transport evidence |
| Process map exit | 0; individual verbs retain independent process envelopes and nonzero exits |
| Raw logs | Private scratch only: `/var/tmp/c1/execution-fd8d0189/raw/` |

## Actual CLI process map

| Engine | Verb | Exit | Result |
|---|---:|---:|---|
| PGLite | init | 0 | Fresh database-only brain created; embedding check deliberately skipped by init flag. |
| PGLite | import | 0 | Imported 3 pages and 3 chunks. |
| PGLite | embed | 0 | Deterministic embedding setup exercised; no stale chunks remained (`checked: 3`, `drifted: 0`). |
| PGLite | search | 0 | Returned `notes/rivers` as the keyword-exact first result. |
| PGLite | query | 0 | Returned `notes/rivers` as top semantic result. |
| PGLite | get | 0 | Returned the imported Rivers page. |
| PGLite | remember | 0 | Inserted the fact, committed. |
| PGLite | recall | 0 | Returned the remembered fact. |
| Rust | init | 0 | Fresh Rust brain created with normal `--rust`, but setup migration `0.53.0` recorded `migration_failed`; the init result leaves it unfinished/pending. This is not a clean setup pass. |
| Rust | import | 0 | Imported 3 pages and 3 chunks. |
| Rust | embed | 1 | Refused: `executeRaw` / `raw_sql` unavailable. |
| Rust | search | 1 | Refused: `search` / `raw_sql` unavailable. |
| Rust | query | 1 | Refused: `query` / `raw_sql` unavailable. |
| Rust | get | 0 | Returned the imported Rivers page. |
| Rust | remember | 0 | Inserted the fact, committed; its consumer logs the later `hasRearmableTargets` persistence stop. |
| Rust | recall | 0 | Returned the remembered fact. |

### Complete Rust CLI refusal envelopes

`embed` (exit 1):

```text
[consent] embed: cost cap $0.25 (the $0.00 estimate x1.5). Set your own with --max-usd <usd>.
[AGENT]
why: [migrations_pending] 1 upgrade migration(s) have not finished on this brain yet (0.53.0); the command ran, and gbrain apply-migrations --yes --no-autopilot-install finishes the upgrade.
actor: agent
next: run: gbrain apply-migrations --yes --no-autopilot-install
[/AGENT]
Error [engine_capability_missing]: This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.
Fix: Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.
```

```json
{
  "error":"engine_capability_missing",
  "code":"engine_capability_missing",
  "message":"This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.",
  "suggestion":"Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.",
  "docs":"https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell",
  "detail":"member=executeRaw capability=raw_sql outcome=none written=nothing",
  "reason":"raw_sql",
  "docs_cmd":["gbrain","errors","engine_capability_missing"],
  "class":"caller",
  "retryable":false,
  "contract_version":1
}
```

`search` (exit 1):

```json
{
  "error":"engine_capability_missing",
  "code":"engine_capability_missing",
  "message":"This brain's engine does not support search yet (it needs the raw_sql capability), so nothing ran.",
  "suggestion":"Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.",
  "docs":"https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell",
  "detail":"member=search capability=raw_sql outcome=none written=nothing",
  "reason":"raw_sql",
  "docs_cmd":["gbrain","errors","engine_capability_missing"],
  "class":"caller",
  "retryable":false,
  "contract_version":1
}
```

`query` (exit 1):

```json
{
  "error":"engine_capability_missing",
  "code":"engine_capability_missing",
  "message":"This brain's engine does not support query yet (it needs the raw_sql capability), so nothing ran.",
  "suggestion":"Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.",
  "docs":"https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell",
  "detail":"member=query capability=raw_sql outcome=none written=nothing",
  "reason":"raw_sql",
  "docs_cmd":["gbrain","errors","engine_capability_missing"],
  "class":"caller",
  "retryable":false,
  "contract_version":1
}
```

## Actual MCP stdio map

Every listed call completed at the transport/RPC level: no timeout or startup transport error. “OK” means the MCP RPC returned; payload-level `isError: true` is stated below. Server stderr was captured separately: PGLite logged an expected backup status for a brain without a Git remote; Rust logged migration-pending, backup `executeRaw/raw_sql` failures, and persistence/publication errors. Those logs are evidence, not transport failures.

| Engine | Requested verb | Advertised actual tool | Transport | Result |
|---|---|---|---|---|
| PGLite | import | none | MCP stdio | Not advertised. There is no client-filesystem bulk import tool; the actual bulk-import path is host-local `gbrain import <file|dir>`, which was exercised above. |
| PGLite | search | `search` | MCP stdio | OK; found Rivers. |
| PGLite | query | `query` | MCP stdio | OK; found Rivers. |
| PGLite | get | `get_page` | MCP stdio | OK; returned Rivers. |
| PGLite | remember | `remember` | MCP stdio | OK; schema inspection chose registered `fact`; response duplicate because CLI had already committed the same fact. |
| PGLite | recall | `recall` | MCP stdio | OK; returned fact and imported-page results. |
| PGLite | put_page | `put_page` | MCP stdio | OK; created `notes/c1-effect-source`, queued link work, then the stdio server committed it. |
| Rust | import | none | MCP stdio | Not advertised; same host-local semantics as PGLite. |
| Rust | search | `search` | MCP stdio | RPC OK, payload refusal: `member=search capability=raw_sql outcome=none written=nothing`. |
| Rust | query | `query` | MCP stdio | RPC OK, payload refusal: `member=query capability=raw_sql outcome=none written=nothing`. |
| Rust | get | `get_page` | MCP stdio | OK; returned Rivers. |
| Rust | remember | `remember` | MCP stdio | OK; duplicate of committed CLI fact. |
| Rust | recall | `recall` | MCP stdio | RPC OK, payload refusal: `member=listSlotRows … capability=facts outcome=none written=nothing`. |
| Rust | put_page | `put_page` | MCP stdio | RPC OK, payload refusal: `executeRaw` / `raw_sql`; write receipt is `failed`, so no links effect was created. |

### Complete Rust MCP refusal envelopes

`search`:

```json
{
  "error":"engine_capability_missing",
  "code":"engine_capability_missing",
  "message":"This brain's engine does not support search yet (it needs the raw_sql capability), so nothing ran.",
  "suggestion":"Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.",
  "docs":"https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell",
  "detail":"member=search capability=raw_sql outcome=none written=nothing",
  "reason":"raw_sql",
  "docs_cmd":["gbrain","errors","engine_capability_missing"],
  "class":"caller",
  "retryable":false,
  "contract_version":1
}
```

`query`:

```json
{
  "error":"engine_capability_missing",
  "code":"engine_capability_missing",
  "message":"This brain's engine does not support query yet (it needs the raw_sql capability), so nothing ran.",
  "suggestion":"Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.",
  "docs":"https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell",
  "detail":"member=query capability=raw_sql outcome=none written=nothing",
  "reason":"raw_sql",
  "docs_cmd":["gbrain","errors","engine_capability_missing"],
  "class":"caller",
  "retryable":false,
  "contract_version":1
}
```

`recall`:

```json
{
  "error":"engine_capability_missing",
  "code":"engine_capability_missing",
  "message":"This brain's engine does not support listSlotRows (world-only policy not yet ported in this slice) yet (it needs the facts capability), so nothing ran.",
  "suggestion":"Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.",
  "docs":"https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell",
  "detail":"member=listSlotRows (world-only policy not yet ported in this slice) capability=facts outcome=none written=nothing",
  "reason":"facts",
  "docs_cmd":["gbrain","errors","engine_capability_missing"],
  "class":"caller",
  "retryable":false,
  "contract_version":1
}
```

`put_page`:

```json
{
  "error":"engine_capability_missing",
  "code":"engine_capability_missing",
  "message":"This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.",
  "suggestion":"The put_page write (request_id 3be0a786-a8c3-4f67-b159-164a0441f13c) ended failed with engine_capability_missing; it will not publish. Read the receipt and the current state before deciding to submit again; a new attempt needs a new request_id. Next: get_write_request {\"request_id\":\"3be0a786-a8c3-4f67-b159-164a0441f13c\"}",
  "write_request":{"request_id":"3be0a786-a8c3-4f67-b159-164a0441f13c","state":"failed","retry_after_ms":null,"outcome":{},"created_at":"2026-12-13T09:44:56.189Z","updated_at":"2026-12-13T09:44:56.236Z"},
  "write_error":"storage_error",
  "fix":{"mcp":{"tool":"get_write_request","arguments":{"request_id":"3be0a786-a8c3-4f67-b159-164a0441f13c}},"consent":[],"actor":"agent","next":"run","why":"The receipt is final; read it (and the target) before deciding whether a new write is needed.","requires_exclusive":false},
  "docs_cmd":["gbrain","errors","engine_capability_missing"],
  "class":"caller",
  "retryable":false,
  "contract_version":1
}
```

## Post-commit links/effects and drain result

### PGLite positive control — passed

The actual MCP `put_page` response reported `mention_links: "queued"`. Before the explicit probe, the live database already had two committed effects for that exact MCP request:

| Effect | State before | Outcome | State after explicit drain |
|---|---|---|---|
| `embedding` | committed | `{}` | committed |
| `links` | committed | `{"added":1,"links":"committed","removed":0,"skipped_targets":[]}` | committed |

The first scratch probe supplied an invalid non-UUID host ID and rejected before draining; this was a probe defect, not an app failure. The corrected standalone probe used a UUID host ID and completed successfully with `runPersistenceEffects` returning `0`, leaving both committed effect rows unchanged. This proves the requested PGLite positive control: a real MCP post-commit links effect existed, committed one link, and a subsequent drain was clean.

### Rust stop — observed, no fix applied

Rust MCP `put_page` failed before publication with the full `executeRaw/raw_sql` envelope above; consequently no queued link was created for that request. A direct post-commit probe also could not query Rust `persistence_effects`, because its observation query itself was refused at `executeRaw` / `raw_sql`. The CLI `remember` nevertheless recorded the consumer-side stop:

```text
[persistence] phase=execution reason=storage_error message="This brain's engine does not support hasRearmableTargets yet (it needs the raw_sql capability), so nothing ran."; unfinished work remains tracked; fix: gbrain sources writer status --json; docs: docs/ENGINES.md#persistence-consumer-log
```

The direct source stop is `src/core/persistence/effects.ts:954`: `requireLegacyPart5Sql(engine, 'hasRearmableTargets')`. `PersistenceConsumer.drainEffects()` calls it at `src/core/persistence/consumer.ts:917`. No code was changed.

## Byte identity

Raw bytes are authoritative. The comparison normalizes only UUID/request/brain IDs, ISO instants, run paths, and loopback ports, each recorded in the private manifest. It does not claim identity where normalized outputs differ.

| Artifact | Raw equal | Normalized equal | Honest result |
|---|---:|---:|---|
| CLI init | no | no | Different engines and Rust migration state. |
| CLI import | no | no | Different engine output/timing. |
| CLI embed | no | no | PGLite succeeds; Rust capability refusal. |
| CLI search | no | no | PGLite result versus Rust refusal. |
| CLI query | no | no | PGLite result versus Rust refusal. |
| CLI get | no | no | Same content, but engine-specific serialized field order/shape remains. |
| CLI remember | no | yes | Same semantic committed receipt after ID/time masking. |
| CLI recall | no | yes | Same semantic fact response after timestamp masking. |
| MCP stdio aggregate | no | no | Expected: PGLite success rows versus Rust refusal rows. |

### Precise non-identity fields

- Import JSON differs only in `duration_s`: PGLite `0.3`, Rust `0.1`; imported/chunk/file counts match.
- Get JSON differs in engine-generated `knowledge_revision`, `text_projection_revision`, `revision`, `created_at`, `updated_at`, and `ingested_at`. The imported content hash, slug, title, body, source path, tags, and trust/origin fields match. These are IDs/times, but field ordering remains engine-specific, so the raw and normalized artifacts are still not claimed byte-identical.
- The normalized remember/recall successes are a semantic equal result after the declared ID/time masks only; their raw bytes differ.

## Ownership and mapped stops

All named input commits are ancestors of the tested head:

| Scope | SHA | Relationship / mapped evidence |
|---|---|---|
| carry | `bbda503ef301680334bc86307831a17ae973bcad` | ancestor |
| queue | `7c61c80e425053afaf78e9a46c1d8c1fc2a97da1` | ancestor |
| journal | `7da81050b92d3737f303e6f49e99622769c7b495` | ancestor |
| PR11505 head | `b6d99c12303847d990f30e0a8a79f021b41e3b84` | ancestor; this does not assert remote merge status |
| part8/part9 refs | unavailable locally | no ownership claim made |

Lane assignment is based on `merge-base --is-ancestor` evidence, not a line’s directory or an assumed inherited boundary. In particular, the `search` and `query` raw-SQL guards below are ancestors of PR11505 only, not of carry, queue, or journal. The next carry work is the underlying coverage port; any later guard coordination belongs with PR11505 and must preserve its documented purpose: prevent `last_retrieved_at` partial writes before a later coverage failure. Do not blindly remove the guard.

| Concern | File:line | Blame owner SHA | Actual observation |
|---|---|---|---|
| search capability entry | `src/core/ops/search.ts:741` | `c3b0f5933793daa584c06e887854566fdb68ae31` | Rust CLI/MCP search refuses `raw_sql`. |
| query capability entry | `src/core/ops/search.ts:965` | `c3b0f5933793daa584c06e887854566fdb68ae31` | Rust CLI/MCP query refuses `raw_sql`. |
| post-commit effects insertion | `src/core/persistence/effect-journal.ts:52` | `99493d498c640d12128ce664351d4d0e53e49a9b` | PGLite actual MCP write produced committed embedding + links effects. |
| drain stop | `src/core/persistence/effects.ts:954` | `e36cf723f53e90cf804a2db477b6bb880837a934` | `hasRearmableTargets` blocked Rust consumer/drain. |
| consumer drain caller | `src/core/persistence/consumer.ts:917` | `5f8b64da63dd3c888ee92923ec2066895c8b98d0` | consumer reports the exact persistence stop after Rust remember. |
| Rust member mapping | `src/core/rust-engine/members/persistence.ts:27,161` | current tested tree | maps `hasRearmableTargets`/`insertPublicationEffects` to `persistence_journal`; runtime is still blocked earlier at legacy/raw-SQL gate. |
| facts recall mapping | `src/core/rust-engine/members/facts.ts:252` | current tested tree | MCP recall refuses `listSlotRows`, capability `facts`. |
| page trust mapping | `src/core/rust-engine/members/pages.ts:91` | current tested tree | C1 lineage fixture maps `readPageTrustRows` to pages; supporting scratch result below passed this targeted coverage. |
| import embedding | `src/core/import-file.ts:686` (within `:686-823`) | shared ancestry (present in carry/queue/journal/PR11505); not an ownership assertion | exact call invokes `embedBatchKeepingUsable`, then stamps inputs and upserts chunks. Typed evidence below confirms a non-null 1536-value vector and zero stale chunks on each imported Rivers page. |
| MCP `put_page` admission | `src/core/ops/pages.ts:388` → `src/core/persistence/page-mutations.ts:268` | shared ancestry (present in carry/queue/journal/PR11505); not an ownership assertion | exact `put_page` handler delegates to `submitPageMutation`; PGLite admitted and produced committed embedding/links effects, while Rust stopped at `executeRaw/raw_sql` before publication. |
| MCP `remember` admission | `src/core/verbs.ts:246` → `src/core/persistence/memory-mutations.ts:237` | shared ancestry (present in carry/queue/journal/PR11505); not an ownership assertion | distinct PGLite stdio write was accepted, then committed via real receipt poll; Rust accepted but its receipt read/drain hit capability stops. |
| MCP `remember` receipt read | `src/core/ops/persistence.ts:252-255` | shared ancestry (present in carry/queue/journal/PR11505); not an ownership assertion | exact `get_write_request` MCP path: checks receipt access, then calls `getWriteRequest`. Rust receipt poll stops at `executeRaw/raw_sql`. |
| queue historical names | `src/core/rust-engine/members/jobs.ts:9-27` | current tested tree | guard failure names six additions outside its allowlist; see supplied supporting evidence. |

## Gap-closure evidence

### Distinct real MCP `remember`

The original MCP remember row was a duplicate of the CLI fact. A new real stdio call was therefore made on each existing isolated brain, with a UUID-bearing distinct fact against the existing `notes/rivers` entity and real `get_write_request` polling.

- PGLite: initial MCP response was correctly `write_pending`; the terminal receipt committed request `90365682-8fdf-43cf-972b-faf19bcd0fee`, inserted fact `#5`, and reported one queued embedding effect. It is a real admission/commit-path proof, not a duplicate.
- Rust: initial MCP response was also `write_pending`; its receipt poll then refused `executeRaw/raw_sql`. The direct drain, deliberately called before any observer, refused `hasRearmableTargets/raw_sql`; a typed `readRequestEffects` then also refused at `persistence_journal`. This proves the observed stop order and does not let a raw observer mask the drain stop.

### Appendix: complete distinct-MCP receipt/drain/observer refusals

Rust receipt poll for request `e3f15eba-2ea8-4a2c-aafc-3e145529f899`:

```json
{
  "error":"engine_capability_missing",
  "code":"engine_capability_missing",
  "message":"This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.",
  "suggestion":"Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.",
  "docs":"https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell",
  "detail":"member=executeRaw capability=raw_sql outcome=none written=nothing",
  "reason":"raw_sql",
  "docs_cmd":["gbrain","errors","engine_capability_missing"],
  "class":"caller",
  "retryable":false,
  "contract_version":1
}
```

Direct `runPersistenceEffects` before any observer:

```text
OperationError: This brain's engine does not support hasRearmableTargets yet (it needs the raw_sql capability), so nothing ran.
```

Typed observer after the drain attempt:

```text
OperationError: This brain's engine does not support readRequestEffects yet (it needs the persistence_journal capability), so nothing ran.
```

### Import vectors, not just chunks

Typed `getChunks(..., { includeEmbedding: true })` on imported `notes/rivers` returned a non-null `Float32Array` of length 1536 on both existing isolated brains. Typed `countStaleChunks({ sourceId: 'default' })` returned `0` for both. Thus import created usable deterministic vectors even though the later Rust `embed --stale` command itself refuses at `executeRaw/raw_sql`.

### Combined verb × transport map

The requested six-verb map contains import, search, query, get, remember, and recall. CLI is one process per verb. MCP import is represented by the discovered absence of an import tool and the actual host-local import semantics; its `file:line` therefore points at the CLI import implementation. “Raw equality” compares the PGLite and Rust raw artifacts for each row; no `yes` result is claimed in this map. The lane columns say where the observed blame SHA is present by ancestry, not who owns a fix. `present` means the line predates that lane head; `PR11505 only` means it is absent from carry/queue/journal and appears only in PR11505. The recommended owner/next stop is stated separately in the outcome text. Part8/part9 refs were unavailable, so their column is `unknown`.

| Verb | Transport | PGLite outcome | Rust outcome | Raw equality | File:line | carry present | queue present | journal present | PR11505 present | part8/9 | Envelope reference | Recommended next stop |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| import | CLI | success: 3 pages/3 chunks | success: 3 pages/3 chunks | no (`duration_s` 0.3 vs 0.1) | `src/core/import-file.ts:222`; embedding call `:686-823` | yes | yes | yes | yes | unknown | private `pglite-cli-import.*`, `rust-cli-import.*` | none; vectors verified |
| import | MCP stdio | no import tool advertised; host-local CLI is actual semantic | same | NOT MEASURED per row | `src/core/import-file.ts:222` | yes | yes | yes | yes | unknown | `*-mcp-stdio.json`, row `import` | none |
| search | CLI | success: Rivers keyword hit | exit 1 refusal `search/raw_sql` | no | `src/core/ops/search.ts:741` | no | no | no | yes only | unknown | `pglite-cli-search.*`, `rust-cli-search.*` | carry coverage port; coordinate guard with PR11505 |
| search | MCP stdio | RPC success, Rivers result | RPC success; payload refusal `search/raw_sql` | NOT MEASURED per row | `src/core/ops/search.ts:741` | no | no | no | yes only | unknown | `*-mcp-stdio.json`, row `search` | carry coverage port; coordinate guard with PR11505 |
| query | CLI | success: Rivers top semantic row | exit 1 refusal `query/raw_sql` | no | `src/core/ops/search.ts:965` | no | no | no | yes only | unknown | `pglite-cli-query.*`, `rust-cli-query.*` | carry coverage port; coordinate guard with PR11505 |
| query | MCP stdio | RPC success | RPC success; payload refusal `query/raw_sql` | NOT MEASURED per row | `src/core/ops/search.ts:965` | no | no | no | yes only | unknown | `*-mcp-stdio.json`, row `query` | carry coverage port; coordinate guard with PR11505 |
| get | CLI | success | success | no (revision IDs + created/updated/ingested timestamps) | `src/core/ops/pages.ts:109` | yes | yes | yes | yes | unknown | `pglite-cli-get.*`, `rust-cli-get.*` | none |
| get | MCP stdio | success | success | NOT MEASURED per row | `src/core/ops/pages.ts:109` | yes | yes | yes | yes | unknown | `*-mcp-stdio.json`, row `get` | none |
| remember | CLI | committed | committed | no raw; normalized equal after ID/time masks | `src/core/verbs.ts:246` → `src/core/persistence/memory-mutations.ts:237` | yes | yes | yes | yes | unknown | `pglite-cli-remember.*`, `rust-cli-remember.*` | journal receipt/drain coordination |
| remember | MCP stdio | distinct write committed after real receipt poll | distinct write accepted, then receipt/drain capability refusal | NOT MEASURED per row | `src/core/verbs.ts:246` → `src/core/persistence/memory-mutations.ts:237` | yes | yes | yes | yes | unknown | `*-gap-evidence-3.json` | journal receipt/drain coordination |
| recall | CLI | fact returned | fact returned | no raw; normalized equal after timestamp masks | `src/core/ops/facts.ts:306` | yes | yes | yes | yes | unknown | `pglite-cli-recall.*`, `rust-cli-recall.*` | facts capability port |
| recall | MCP stdio | success | RPC success; payload refusal `listSlotRows/facts` | NOT MEASURED per row | `src/core/ops/facts.ts:306`; `members/facts.ts:252` | yes | yes | yes | yes | unknown | `*-mcp-stdio.json`, row `recall` | facts capability port |

### Full Rust MCP query refusal envelope

```json
{
  "requested_verb":"query",
  "actual_tool":"query",
  "semantics":"query existing imported data",
  "arguments":{"query":"where do rivers meet the sea","limit":5},
  "outcome":"ok",
  "response":{
    "content":[{
      "type":"text",
      "text":"{\n  \"error\": \"engine_capability_missing\",\n  \"code\": \"engine_capability_missing\",\n  \"message\": \"This brain's engine does not support query yet (it needs the raw_sql capability), so nothing ran.\",\n  \"suggestion\": \"Run it on a pglite or postgres brain, or wait for a gbrain release whose Rust engine supports it.\",\n  \"docs\": \"https://github.com/garrytan/gbrain/blob/master/docs/ENGINES.md#the-rust-engine-shell\",\n  \"detail\": \"member=query capability=raw_sql outcome=none written=nothing\",\n  \"reason\": \"raw_sql\",\n  \"docs_cmd\": [\n    \"gbrain\",\n    \"errors\",\n    \"engine_capability_missing\"\n  ],\n  \"class\": \"caller\",\n  \"retryable\": false,\n  \"contract_version\": 1\n}"
    }],
    "isError":true
  }
}
```

## Supporting scratch gate evidence supplied with this execution

The following results were supplied as additional scratch evidence and were not re-run here because the main agent owns the parity-boundary suites:

- All three arms passed: `aliasCanonicalRefs` (3), held coverage (3), `sync-hold-checkpoints-direct` (2), `page-trust-rows` (1), `remote-stdio-keyword` (7), `journal-effects` (3), and `journal-remember` (27).
- `c1-journal-put-pages`: 9 pass / 2 fail per arm. The call-coverage expectation requires `readWriteRequestsByRequestIds`; composition preserves carry `readBatchRows` (SQL original bytes plus typed `BatchRequestRows` / `listWriteRequestsByRequestIds` on Rust), so `declaredButNotCalled` fails before that case’s Rust run. Trailing tally: 9 instead of 10. No parity refusal or behavioral divergence was reported.
- `part5-rule409` guard: 1 pass / 1 fail per arm. Queue adds historical names outside the allowlist: `claimNextJob`, `countLeasePressure`, `deleteTerminalJob`, `listJobs`, `promoteDelayedJobs`, and `renewJobLease`.
- `part7-exact21` caller capture: 16/0 per arm.

## Unit audit

Existing focused tests are present: `test/engine-parity/c1-carry-import-embeddings.test.ts`, `test/c1-carry-fresh-rust-mcp-lineage.test.ts`, and `test/rust-remember-settles-e2e.slow.test.ts`. They were intentionally not run here because the user assigned parity-boundary suites to the main agent. The real-process map above closes the transport-level gap those in-process tests do not cover.

## Issues, not fixed

1. Rust lacks the required runtime capabilities for C1 search/query/embed and MCP recall/put_page. The complete process envelopes above identify the exact stopped member and capability. This is an implementation gap, not a harness issue.
2. The Rust init result reports one pending/failed migration (`0.53.0`). The runner did not apply migrations because the requested map was fresh init plus behavior observation, not a configuration repair.
3. The supplied composition guards fail on historical-name/coverage expectations despite no reported parity divergence. They need owner triage; no mapping-session change was made.

## No repository changes

`git status --porcelain=v1` was empty before execution. This task made no repository edits, commits, or external communications.
