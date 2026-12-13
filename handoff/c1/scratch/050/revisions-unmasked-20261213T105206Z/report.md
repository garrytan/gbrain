# EMBER-c1-050 — fresh, unmasked MCP page revisions

TL;DR: We learned these three fields are opaque UUID revision tokens, not numeric counters. Fresh imports differ even between two PGLite brains and between two Rust brains, while all three fields agree within each imported page and remain stable over repeated actual MCP reads. You should make no product implementation change for this difference; compare token relationships and lifecycle behavior rather than erase the fields or demand equal random bytes.

## Exact fresh values

Actual stdio MCP tool: `get_page`, arguments `{"slug":"notes/rivers"}`. Values below are unmodified parsed JSON from `response.content[0].text`. Every cell has JSON/JavaScript type **string** and validates as a UUID v4.

| Field | PGLite fresh import 1 (`--pglite --db-only`) | Rust fresh import 1 (`--rust`) |
|---|---|---|
| `knowledge_revision` | `227477e6-1306-4fc5-a3f6-5b018887e924` | `d4f018b5-9922-4be7-a0f9-d8e48456dafe` |
| `text_projection_revision` | `227477e6-1306-4fc5-a3f6-5b018887e924` | `d4f018b5-9922-4be7-a0f9-d8e48456dafe` |
| `revision` | `227477e6-1306-4fc5-a3f6-5b018887e924` | `d4f018b5-9922-4be7-a0f9-d8e48456dafe` |

Independent fresh-import controls, identical input files:

| Field | PGLite fresh import 2 | Rust fresh import 2 |
|---|---|---|
| `knowledge_revision` | `e7ed18a1-9f46-4345-84fb-ced66ab77c77` | `4b880bbe-a104-4904-86cf-96410518557d` |
| `text_projection_revision` | `e7ed18a1-9f46-4345-84fb-ced66ab77c77` | `4b880bbe-a104-4904-86cf-96410518557d` |
| `revision` | `e7ed18a1-9f46-4345-84fb-ced66ab77c77` | `4b880bbe-a104-4904-86cf-96410518557d` |

Each brain received two consecutive actual MCP gets: 8 successful reads total. The second read exactly preserved every value in its table column. No masking was applied. Literal cross-engine equality is FALSE; the tested revision relationships agree.

## What the fields mean, from implementation

- `knowledge_revision`: logical canonical-state identity. PostgreSQL/PGLite column type is `UUID`, with `gen_random_uuid()` as its default (`src/core/page-state/schema.ts:50-58`). Canonical changes replace the UUID and clear the projection token (`:73-101`). Rust stores `String` / `Option<String>` (`rust/crates/gbrain-store/src/pages.rs:148-150`); a new page allocates `env.new_uuid()` (`:1377-1378`), canonical changes allocate another (`:1398-1411`). `SystemEnv::new_uuid` gets operating-system random bytes and creates a v4 UUID (`rust/crates/gbrain-store/src/env.rs:29-45`). It is not an incrementing counter or a content hash.
- `text_projection_revision`: the knowledge token whose sanitized text/search chunks were atomically installed (`src/core/types.ts:102-105`). The SQL seal sets `text_projection_revision=knowledge_revision` only if the caller's revision still matches (`src/core/engine-sql/chunks.ts:1117-1126`). Rust validates the supplied UUID, checks the current knowledge token, then copies it (`rust/crates/gbrain-store/src/import_members.rs:151-171`). It is not a separately allocated random UUID and not a counter. A null/stale token must not be hidden.
- `revision`: snapshot's knowledge token exposed for optimistic writes. SQL snapshot copies `knowledge_revision` into `revision` (`src/core/page-state/snapshot.ts:140`); Rust does the same (`rust/crates/gbrain-store/src/pages.rs:1630-1634`). MCP projects that snapshot revision without generating another (`src/core/ops/pages.ts:254-255`, `src/core/ops/get-page-projection.ts:206-211`).

The input is identical but fresh databases allocate independent logical state identities. This is why the strings differ. The deterministic embedding stub makes vectors deterministic, not database UUIDs.

## Hypotheses evaluated

1. **Numeric revision counters disagree — rejected.** Actual JSON values are strings in UUID-v4 form; SQL declares UUID and Rust explicitly generates random UUID bytes, not incremented integers.
2. **Rust has a stale/missing text projection — rejected for this fixture.** In all four fresh brains `text_projection_revision === knowledge_revision === revision`, all non-null. No claim is made about unsealed or subsequently edited pages.
3. **MCP synthesizes a new token on every read — rejected.** Consecutive actual MCP reads preserve the values; both engine snapshot implementations and the projection pass the stored knowledge token through.
4. **Independent fresh-import identity explains unequal bytes — accepted.** The second same-engine fresh import also differs for BOTH engines. Implementation shows exactly where random allocation occurs and where the other two fields reuse that token.
5. **The missing trust bridge prevents a meaningful Rust read — not the observed outcome.** The refreshed scratch source includes the real PR11505 `readPageTrustRows` implementation from the composed probe (`src/core/rust-engine/store-members/cli-reads-import.ts:77-83`). All four actual MCP sessions returned the page successfully. This does not claim that the standalone requested branch serves that bridge.
6. **Embedding succeeded on both engines — rejected and disclosed.** Both imports succeeded with 3 imported pages / 3 chunks / 0 errors. PGLite `embed --stale --yes --json` exited 0 with 0 embedded; Rust exited 1 with the existing `executeRaw` / `raw_sql` capability refusal. The runner preserved that result and continued to get_page; it did not apply a workaround. The projection seal already matches on the imported page. Thus this report is about the revision fields, not a green embedding comparison.

## Decision and discriminating test proposal — no implementation

The earlier audit's label “generated UUID” was correct for the knowledge token but imprecise for the two dependent fields. These are meaningful revision relationships, not arbitrary disposable fields. Do NOT call the unmasked outputs byte-equal, and do NOT independently mask all three fields into an unconditional pass.

Proposed future strict test:

1. Import the same generic page into isolated PGLite and Rust brains. Read actual MCP get_page and retain the raw values.
2. Require UUID-string type, `revision === knowledge_revision`, and, after a completed text seal, `text_projection_revision === knowledge_revision` on each arm.
3. Repeat reads and a non-canonical/index-only update: require unchanged knowledge tokens. Make a real canonical edit: require knowledge token changes and get revision follows it; observe unsealed state before sealing and equality after sealing. A stale expected_revision must refuse without mutation.
4. When comparing across independently initialized databases, use a consistent per-page/state token bijection, not three unrelated wildcard masks. A mutant setting only text_projection_revision or revision to a different UUID, clearing one, or converting one into an integer must fail. A mutant that churns the token on reads must fail.

Existing engine-level tests already cover canonical change/no-change and stale revision conflicts (`test/engine-parity/pages.test.ts:155-192`; `rust/crates/gbrain-store/tests/pages.rs:156-172`), but this investigation did not execute those suites or claim complete lifecycle coverage. It only executed the focused fresh-import/read controls above.

## Pins, method, and scope

- Requested branch: `/code/garrytan/gbrain`, `vorflux/c1-carry`, head `3c90bcfc366214c08aac1b5d9df9164089322063`.
- Composed probe source: `/code/c1-053-stacktop-probe`, head `ab14d259d36cbb63b50f82ce08f4450f888024b5`.
- Refreshed source snapshot: `/var/tmp/c1/050/revisions-unmasked-20261213T105206Z/source`. Copied composed `src/`, then overlaid exactly the three runtime files changed on the requested branch after shared ancestor `0a7fdd4ef6fd056b0e54483ceaf9a03ea90ed88c`: `facts.ts`, `pool-pairs.ts`, and `transcript-quote.ts`. Full paths and SHA256s are in manifest.json. Verified these are the only runtime snapshot differences from ab14. No source edits in any repository and no merges or commits.
- Loaded addon: `/code/c1-stacktop-probe/rust/target/addon/gbrain_engine.linux-x64-glibc.node`.
- Addon SHA256 before/after: `368dcb3ba8a293691ee5117cb66a30be44aeeade80e96fdf1626ec537b841c6c`.
- Reused build log: `/var/tmp/c1/stack-rust-build.log`, which names that original composed worktree. Its current source head is `fd8d01899e9d78b0d4e6259aa6e2edb65dc467e3`; its Rust tree and the refreshed composed probe's Rust tree both equal `0be659eaf426d7b50faaac9b3de3962d07f4351e`. No addon rebuild was performed; this is reused-build provenance, not a new compile attestation.
- Clean-room generic fixture: the original three river/mountain/kitchen notes, with all four imports consuming the same directory. Hashes saved in fixture-hashes.json.
- Real CLI child processes use `env -i`, isolated fresh HOME under this run, `GBRAIN_HOME=''`, `--no-env-file`, startup hooks/sweeps off, and the deterministic localhost-only 1536-dimensional embedding endpoint. Real MCP SDK StdioClientTransport starts the CLI `serve` process. Only tools/list and get_page were called; no search, journal probe, recall, or owner-brain access.
- The first run stopped at the Rust embedding refusal; continuation skipped completed init/import steps, retained their original evidence, and continued MCP collection without reimporting those homes. Independent import 2 used wholly new homes.
- All three repository statuses were clean at completion and heads remained pinned. No PR, external message, Rust edit, or owner database access. Local stub was terminated. No VMs created; 0 VMs left.

Evidence index (scratch; no secrets/environment dumps): manifest.json, summary.json, fixture-hashes.json, run.sh, mcp-get.ts, and raw/*-mcp.json under `/var/tmp/c1/050/revisions-unmasked-20261213T105206Z/`.

https://github.com/garrytan/gbrain/blob/3c90bcfc366214c08aac1b5d9df9164089322063/src/core/page-state/schema.ts#L50-L101
