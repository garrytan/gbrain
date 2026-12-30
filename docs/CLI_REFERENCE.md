# CLI reference

<!-- GENERATED FILE — do not edit by hand. -->
<!-- Source: docs/contracts/public-surface.json, src/core/operation-manifest.generated.ts, src/cli/command-table.ts, src/cli/top-help.ts -->
<!-- Regenerate: bun run build:cli-reference (or bun run regen:all) -->
<!-- Freshness-guarded by bun run check:cli-reference (scripts/ci-doc-checks.sh and bun run verify). -->

Contracted CLI surface generated from [`docs/contracts/public-surface.json`](contracts/public-surface.json): **285 commands**, **828 flags**, **4 `--json` fields**, **618 config keys**, and **1123 registered error exit codes** (see [stability policy](STABILITY.md#what-stays-the-same-on-stable)).

Run `gbrain <command> --help` for full usage, subcommands, and examples. For MCP tools, see [MCP tool reference](mcp/TOOL_REFERENCE.md) (starter surface) and [MCP tool catalog](TOOL_CATALOG.md) (full MCP catalog).

## Contents

- [Commands and flags](#commands-and-flags) ([A](#a) · [B](#b) · [C](#c) · [D](#d) · [E](#e) · [F](#f) · [G](#g) · [H](#h) · [I](#i) · [J](#j) · [K](#k) · [L](#l) · [M](#m) · [N](#n) · [O](#o) · [P](#p) · [Q](#q) · [R](#r) · [S](#s) · [T](#t) · [U](#u) · [V](#v) · [W](#w))
- [Contracted JSON fields](#contracted-json-fields)
- [Config key namespaces](#config-key-namespaces)
- [Exit codes](#exit-codes)

## Commands and flags

Flags listed below are the contracted flags tracked in `public-surface.json` (operation parameters, curated CLI help records, and the skill-resolver surface); `—` means the command carries no contracted flags in the manifest (check `gbrain <command> --help`).

### A

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain access` | — | Run `gbrain access --help`. |
| `gbrain advisor` | — | Run `gbrain advisor --help`. |
| `gbrain agent` | — | Run `gbrain agent --help`. |
| `gbrain anomalies` | — | v0.29: cohort-based statistical anomalies (tag, type) |
| `gbrain append` | — | Run `gbrain append --help`. |
| `gbrain apple-contacts` | — | Change Apple Contacts through GBrain Helper; writes off by default |
| `gbrain apply-migrations` | `--accept-reviewed-inventory`, `--acknowledge-no-backup`, `--backup-confirmed`, `--confirm-quiesced`, `--content-root`, `--dry-run`, `--export-db-only`, `--export-source`, `--force`, `--force-all`, `--force-orchestrator`, `--force-retry`, `--force-schema`, `--host-dir`, `--json`, `--list`, `--migration`, `--mode`, `--no-autopilot-install`, `--non-interactive`, `--require-db`, `--yes` | Run pending migration orchestrators (schema, data and host-file migrations). |
| `gbrain at-risk` | `--as-of`, `--audience`, `--include`, `--kinds`, `--limit`, `--source-id`, `--team`, `--window-days` | What needs the user this week at home and on their teams (bills, renewals, deadlines, invoices), overdue or at risk first, each with a reason and a proposed action. |
| `gbrain attribution` | `--fact`, `--slug`, `--take`, `--timeline`, `--versions` | Admin read: who created and who last changed a page, or one of its facts, takes or timeline entries. |
| `gbrain auth` | — | Manage legacy tokens + OAuth 2.1 clients |
| `gbrain autopilot` | `--force`, `--inject-bootstrap`, `--inline`, `--install`, `--interval`, `--json`, `--no-inject`, `--no-worker`, `--pause`, `--phase`, `--reason`, `--repo`, `--resume`, `--retry-global`, `--status`, `--target`, `--uninstall` | Self-maintaining brain daemon: lint, backlinks, sync, extract, embed and orphans on an interval. |

### B

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain backfill` | — | v0.30.1: run a registered backfill (effective-date, ...) |
| `gbrain backlinks` | `--all`, `--all-sources`, `--as-of`, `--cursor`, `--group`, `--limit`, `--slug`, `--source-id`, `--status`, `--type` | Links to a page, ≤500/call; group:"page" by referrer, newest first. |
| `gbrain backup` | — | Run `gbrain backup --help`. |
| `gbrain batch` | — | Subcommands: status, pickup, release, allow — Opt-in Anthropic batches for atom extraction (half the per-token price) |
| `gbrain beliefs` | — | Belief ledger coverage: enable, disable, status, reconcile, backfill |
| `gbrain bench` | — | Run `gbrain bench --help`. |
| `gbrain book-mirror` | — | Run `gbrain book-mirror --help`. |
| `gbrain bootstrap` | — | Run `gbrain bootstrap --help`. |
| `gbrain brain-skillpack` | — | Skillpacks this brain ships: skills and a scaffold spec to offer the user. |
| `gbrain brainstorm` | — | Bisociation idea generator (hybrid search + far-set + judge) |
| `gbrain bundled-skill` | — | Run `gbrain bundled-skill --help`. |

### C

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain cache` | — | Run `gbrain cache --help`. |
| `gbrain calibration` | — | Run `gbrain calibration --help`. |
| `gbrain call` | — | Raw tool invocation |
| `gbrain cancel-write-request` | `--request-id` | Cancel your accepted write before it publishes; returns the receipt. |
| `gbrain capabilities` | `--ops` | Which gbrain ops this installation serves and this connection can call now, listed or not, with the fix for each one that is not callable. |
| `gbrain capture` | — | Single entrypoint for getting content into the brain (a page; a fact to recall later is `remember`) |
| `gbrain check-backlinks` | — | Find/fix missing back-links across brain |
| `gbrain check-resolvable` | — | Validate skill tree (reachability/MECE/DRY) |
| `gbrain check-update` | — | Check for new versions |
| `gbrain chronicle-backfill` | `--dated-since`, `--dry-run`, `--limit`, `--max-usd`, `--recent`, `--since`, `--yes` | Life Chronicle: queue existing meeting/conversation/calendar pages (by type or under meetings/, conversations/, cal/, calendar/) for timeline-event extraction. |
| `gbrain claims` | — | Subcommands: check — Check a draft's numbers against your allowed-claims facts pages |
| `gbrain claw-test` | — | Run `gbrain claw-test --help`. |
| `gbrain code-callees` | — | What does this symbol call? |
| `gbrain code-callers` | — | Who calls this symbol? |
| `gbrain code-def` | — | Find the definition of a symbol across code pages |
| `gbrain code-refs` | — | Find all references to a symbol (JSON-first) |
| `gbrain compile-context` | — | Compile a deterministic, scanned, budgeted context |
| `gbrain config` | — | Brain config |
| `gbrain conflicts` | `--limit`, `--slug`, `--source-id` | Zero-LLM conflict view of one entity: attributes where notes or facts give 2+ values, newest first with page#paragraph or fact citations. |
| `gbrain connect` | — | Wire Claude Code to a remote gbrain (bearer token) |
| `gbrain connectors` | — | Run `gbrain connectors --help`. |
| `gbrain context-pack` | `--at-risk`, `--budget-tokens`, `--counterparty`, `--entities`, `--entity-refs`, `--include-private`, `--include-quarantined`, `--include-rules`, `--intent`, `--min-trust`, `--prefer-source-id`, `--prior-context`, `--profile`, `--project`, `--session-id`, `--since`, `--source-id`, `--source-ids`, `--window` | Core memory, cards, threads, facts (max 8 entities, zero LLM). |
| `gbrain conversation-parser` | — | Run `gbrain conversation-parser --help`. |
| `gbrain core` | — | Subcommands: list, show, status, add, remove — Always-loaded core memory (also diff\|ack\|init\|suggest) |
| `gbrain correct` | — | Save the user's correction as a standing rule and fix the fact |
| `gbrain creds` | — | Subcommands: list, set, status, use, remove, export, +3 more — Generic credential vault (redacted output; encrypted bundles) |
| `gbrain custody` | — | Subcommands: init, put, get, backup, restore — Encrypted SSH keys and secret files, with backups one recovery key opens |

### D

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain day` | `--date`, `--limit`, `--narrative`, `--week` | Life Chronicle: events + timeline entries on a given day (or its ISO week when week=true), ordered chronologically; each row backlinks to its depth page. |
| `gbrain db-repair` | — | Diagnose/fix Postgres access, engine-free (--yes --apply-rewrites for config rewrites) |
| `gbrain decide` | — | System One decision support (Jev); every slot off by default |
| `gbrain dedupe` | — | Likely duplicate person and company pages, with evidence; read-only |
| `gbrain delete` | `--approval-id`, `--expected-revision`, `--force`, `--purge`, `--request-id`, `--slug`, `--source-id` | Soft-delete a page and remove its markdown file from the source working tree (the source local_path, or sync.repo_path when the source has none). |
| `gbrain delete-skill` | `--expected-revision`, `--name`, `--pack-id`, `--request-id`, `--source-id`, `--source-incarnation` | CAS-delete a canonical shared skill and revoke future managed activation. |
| `gbrain delta` | `--beliefs`, `--budget-tokens`, `--cursor`, `--entities`, `--include-private`, `--min-trust`, `--session-id`, `--since`, `--since-slug` | Pages, facts, thread events changed since a cursor, zero LLM. |
| `gbrain diag` | `--budget-ms`, `--json`, `--query` | One bounded diagnostic bundle: version and build skew, each source's freshness and HEAD lag, held files by code, database connections, and the stage timing of one search. |
| `gbrain doctor` | `--alert`, `--budget-ms`, `--content-audit`, `--dry-run`, `--expect`, `--fast`, `--fix`, `--include-repairs`, `--index-audit`, `--json`, `--locks`, `--max-cost`, `--max-jobs`, `--max-usd`, `--no-embed`, `--no-migrate`, `--only`, `--priority`, `--probe`, `--probe-pglite`, `--remediate`, `--remediation-plan`, `--resume`, `--scope`, `--skills-dir`, `--source`, `--target-score`, `--tier`, `--verbose`, `--yes` | Check brain health; preview and run remediation. |
| `gbrain dream` | — | Run the overnight maintenance cycle once (cron-friendly). |

### E

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain edge-proposals` | — | Run `gbrain edge-proposals --help`. |
| `gbrain edges-backfill` | — | Run `gbrain edges-backfill --help`. |
| `gbrain edit` | `--edits`, `--expected-revision`, `--reason`, `--refuse-lowering`, `--request-id`, `--section`, `--slug`, `--source-id`, `--wait-ms`, `--within` | Small changes: prefer this over put_page. |
| `gbrain embed` | — | Generate/refresh embeddings |
| `gbrain embeddings` | — | Subcommands: enable, prewarm. |
| `gbrain engine` | — | Subcommands: status — Which engine + URL source, engine-free |
| `gbrain entity` | `--include-meta`, `--name`, `--names`, `--prefer-source-id`, `--source-id`, `--variants` | Entity card, zero LLM. |
| `gbrain entity-identity-link` | `--canonical`, `--confidence`, `--entity-id`, `--slug`, `--source-id` | Link a page into a cross-source entity identity group (v1 manual-only; no auto-matching). |
| `gbrain entity-identity-list` | `--entity-id`, `--slug` | List cross-source entity identity groups and their member pages. |
| `gbrain entity-identity-unlink` | `--entity-id`, `--slug`, `--source-id` | Remove a page from a cross-source entity identity group (v1 manual-only). |
| `gbrain entity-timeline` | `--after`, `--before`, `--limit`, `--slug`, `--source-id` | Zero-LLM dated history of one entity: timeline entries, mentions on other pages, and dated facts (superseded/ended marked), oldest first with citations. |
| `gbrain episodes` | — | Run `gbrain episodes --help`. |
| `gbrain errors` | — | Run `gbrain errors --help`. |
| `gbrain eval` | — | Run `gbrain eval --help`. |
| `gbrain export` | — | Coherent Markdown snapshot; fresh output, no overwrite |
| `gbrain extract` | — | Extract links/timeline (idempotent) |
| `gbrain extract-conversation-facts` | — | Run `gbrain extract-conversation-facts --help`. |
| `gbrain extract-entities` | `--source-slug`, `--text`, `--trusted-extraction` | Extract entity names (people, companies) from text and create/update their brain stub pages. |
| `gbrain extraction-pending` | `--include`, `--limit`, `--offset`, `--possible-duplicates-cursor`, `--since-days`, `--unattributed-offset` | List what waits for review: unverified auto-extracted entity stubs (pending; promote or reject them with extraction_review), facts saved without an entity (unattributed; relink each with remember entity + replaces, never forget first), and, when include names it, recently created entity pages whose name is one edit or one acronym letter from another entity (possible_duplicates; flag only, never merged). |
| `gbrain extraction-review` | `--action`, `--of`, `--slugs` | Decide on review rows (batch). |

### F

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain facts` | — | Subcommands: relink — Link facts saved without an entity to the entity they name |
| `gbrain features` | — | Scan usage + recommend unused features |
| `gbrain feedback` | — | retrieval feedback: learned page weights; rate answers with gbrain rate |
| `gbrain fetch` | `--id`, `--include-quarantined`, `--min-trust` | Fetch the full text of one search result by its opaque, source-qualified `id` (OpenAI deep-research contract: the search/fetch pair). |
| `gbrain files` | — | Subcommands: list, upload, upload-raw, signed-url, sync, remove, +1 more. |
| `gbrain find` | `--limit`, `--pattern`, `--source-id`, `--type`, `--types` | Find pages by name or path (what ls/find would answer), sorted by slug. |
| `gbrain find-contradictions` | `--limit`, `--min-trust`, `--severity`, `--slug` | Return suspected-contradiction findings from the most recent `gbrain eval suspected-contradictions` probe run, optionally filtered by slug and/or severity. |
| `gbrain find-trajectory` | `--entity-slug`, `--kind`, `--limit`, `--metric`, `--since`, `--until` | Return the chronological claim trajectory for an entity (typed metric values over time, plus auto-detected regressions and narrative drift). |
| `gbrain forget` | — | Withdraw a fact |
| `gbrain founder` | — | Run `gbrain founder --help`. |
| `gbrain friction` | — | Run `gbrain friction --help`. |
| `gbrain frontmatter` | — | Run `gbrain frontmatter --help`. |

### G

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain get` | `--around-chunk-id`, `--as-of`, `--body`, `--bytes`, `--content-only`, `--context`, `--context-lines`, `--cursor`, `--fuzzy`, `--grammar-diagnostics`, `--grep`, `--include-content`, `--include-deleted`, `--include-quarantined`, `--include-timeline-entries`, `--known-as-of`, `--lines`, `--max-bytes`, `--min-trust`, `--outline-from`, `--section`, `--slug`, `--source-id`, `--view` | Read a page; `section`/`grep` reads one part. |
| `gbrain get_links` | `--all`, `--all-sources`, `--as-of`, `--cursor`, `--during`, `--limit`, `--link-type`, `--slug`, `--source-id`, `--status` | Alias for `gbrain links`. List a page's outgoing links (typed edges to other pages). |
| `gbrain git` | — | Subcommands: commit-push — Commit + push only those paths in a shared checkout (lock, in-memory merge, no rebase/stash); --pull, --push-only |
| `gbrain google` | — | Subcommands: setup, connect, status, disconnect. |
| `gbrain graph` | `--all-sources`, `--depth`, `--direction`, `--hops`, `--link-type`, `--slug`, `--source-id` | Walk the link graph from a page. |
| `gbrain graph-query` | — | Edge-based traversal with type/direction filters |
| `gbrain guests` | — | Subcommands: init — Set up a guest source for outside guests' notes |

### H

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain health` | — | Brain health dashboard (embed coverage, stale pages, orphans) — remote callers see counters over the sources they can read, listed in `counted_sources`. |
| `gbrain history` | `--diff`, `--include-body`, `--known-as-of`, `--limit`, `--slug`, `--source-id` | Page version history, newest snapshot first: metadata only (id, snapshot_at, title, type, tags, frontmatter) for the newest 20 versions by default. |
| `gbrain hook` | — | Run `gbrain hook --help`. |
| `gbrain household` | — | Subcommands: due, add, mark, list — Bills, supplies, birthdays and school dates: what is at risk at home |

### I

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain identity` | — | Who gbrain takes the owner to be, and the signals behind it |
| `gbrain imessage-attachment` | — | The text of one iMessage attachment, by id, through GBrain Helper; off by default |
| `gbrain import` | `--allow-noncanonical-root`, `--calls`, `--convert-documents`, `--exclude`, `--fresh`, `--include-gitignored`, `--json`, `--log-noop`, `--no-embed`, `--prefix`, `--slug`, `--source`, `--source-id`, `--workers` | Import a directory (or one file) of markdown into the brain. |
| `gbrain init` | — | Create brain (PGLite default, no server) |
| `gbrain integrations` | — | Manage integration recipes (senses + reflexes) |
| `gbrain integrity` | — | Run `gbrain integrity --help`. |

### J

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain jobs` | — | Subcommands: submit, list, get, cancel, retry, prune, +4 more. |
| `gbrain join-brain` | `--adapter`, `--follow-policy` | Enroll this authenticated principal to follow approved shared skills. |

### K

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain known-names` | `--brain-scope`, `--cursor`, `--if-digest`, `--source-id`, `--types` | Every name the brain knows a person by (title, aliases, X handles) on the pages this caller may read, with a digest for caching, so a skill or document can be checked for private names on the caller's own machine before it is shared. |

### L

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain last-seen` | `--asof`, `--entity` | Life Chronicle: when an entity was last seen — its own timeline rows OR an event's `who`. |
| `gbrain learned` | `--limit`, `--since`, `--stats` | What the brain learned since you last looked: new facts its extractors saved, facts that disagree (which one is right?), promises people made to you, people who may be the same person (with the gbrain dedupe confirm and reject commands, run on the brain host), thin pages it filled in, and rows you typed into Facts fences (shown, never counted). |
| `gbrain learned-keep` | `--ids` | Keep items from the learned note: mark what the brain learned as right. |
| `gbrain learned-undo` | `--ids`, `--reason` | Undo items from the learned note through the operation that owns each change: a new fact is forgotten (withdrawn; history kept), a promise is dropped, a filled-in page is reverted to the version before it was filled (refused when the page was edited since, with the commands to choose a version). |
| `gbrain leave-brain` | `--enrollment-epoch`, `--installation-id` | Stop only this principal’s enrollment. |
| `gbrain ledger` | — | What your agents did outside the brain, with evidence and totals |
| `gbrain library` | — | Read-only external B2/S3/local reference libraries (cit:v1 citations) |
| `gbrain link` | `--context`, `--from`, `--link-source`, `--link-type`, `--request-id`, `--to`, `--valid-from`, `--valid-until` | Create a typed link (edge) from one page to another in the same source. |
| `gbrain link-add` | `--context`, `--from`, `--link-source`, `--link-type`, `--request-id`, `--to`, `--valid-from`, `--valid-until` | Alias for `gbrain link`. Create a typed link (edge) from one page to another in the same source. |
| `gbrain link-rm` | `--from`, `--link-source`, `--link-type`, `--request-id`, `--to` | Alias for `gbrain unlink`. Remove a link between two pages (optionally only one link_type or link_source). |
| `gbrain link-sources` | — | Link provenances (e.g. markdown, manual) with their edge counts. |
| `gbrain links` | `--all`, `--all-sources`, `--as-of`, `--cursor`, `--during`, `--limit`, `--link-type`, `--slug`, `--source-id`, `--status` | List a page's outgoing links (typed edges to other pages). |
| `gbrain lint` | — | Catch LLM artifacts, placeholder dates, bad frontmatter |
| `gbrain list` | `--include-deleted`, `--limit`, `--offset`, `--slug-prefix`, `--sort`, `--source-id`, `--source-ids`, `--tag`, `--type`, `--updated-after`, `--updated-after-slug`, `--updated-after-source-id`, `--where` | List pages by type, slug_prefix, frontmatter where; what did I touch this week: sort=updated_desc. |
| `gbrain loops` | — | Subcommands: list, show, done, drop, mute — Inspect and manage open loops (mute sender <email>) |
| `gbrain lsd` | — | Lateral Synaptic Drift: inverted-judge brainstorm |

### M

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain maintain` | — | Run `gbrain maintain --help`. |
| `gbrain mcp` | — | Subcommands: grant, verify. |
| `gbrain memory-proposals` | — | Subcommands: list, show, approve, deny — QM's proposed timeline entries and links awaiting your decision |
| `gbrain memory-settings` | — | Memory writeback settings: the mode agents follow, the exact rule text, every mode's rule, background capture state, and whether you may change it. |
| `gbrain migrate` | — | Move the brain between engines (PGLite -> Postgres graduates: plan, then --yes --expect) |
| `gbrain models` | — | Run `gbrain models --help`. |
| `gbrain mounts` | — | Run `gbrain mounts --help`. |

### N

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain notability-eval` | — | Run `gbrain notability-eval --help`. |
| `gbrain notices` | — | Mute/unmute coaching notices; manage week-1 discovery tip |

### O

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain on-this-day` | `--date`, `--limit` | Life Chronicle: events from the same calendar day in PRIOR years ("on this day"). |
| `gbrain onboard` | `--auto`, `--budget-ms`, `--check`, `--days`, `--examples`, `--explain`, `--history`, `--history-decision`, `--history-dir`, `--hourly-usd`, `--import-history`, `--json`, `--max-usd`, `--no-google`, `--no-ingest`, `--no-usd`, `--propose`, `--target-score`, `--yes` | Onboarding plan for the brain: what to fix to reach the target score, and optionally run it; --propose brings mail, calendar and agent sessions in and ranks the jobs the brain could take over. |
| `gbrain onboarding` | — | First-session suggestion: why it shows or not; turn it off |
| `gbrain ontology` | `--asof`, `--entity`, `--include-quarantined`, `--min-confidence` | Life Chronicle: the current resolved per-entity ontology (dimension → value) at `asof` (default now), with provenance + confidence + validity. |
| `gbrain ontology-add` | `--confidence`, `--dimension`, `--entity`, `--source`, `--valid-from`, `--valid-to`, `--value`, `--visibility` | Life Chronicle: record one ontology observation (entity has dimension=value), sourced + confidence-weighted + bi-temporal. |
| `gbrain ontology-contradictions` | `--min-confidence` | Life Chronicle: dimensions with ≥2 distinct current values from ≥2 provenances (genuine disagreement, not temporal supersession). |
| `gbrain ontology-dimensions` | — | Life Chronicle meta-ontology: which dimensions the brain tracks across entities, with entity + observation counts. |
| `gbrain orient` | `--days`, `--entities`, `--limit` | Life Chronicle agent-orientation: the recent timeline (last N days) + the current validity-resolved ontology for the named entities, in one zero-LLM payload, so an agent orients before acting. |
| `gbrain orphans` | — | Find pages with no inbound wikilinks |

### P

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain pages` | — | Run `gbrain pages --help`. |
| `gbrain people` | — | Subcommands: candidates — People your chats keep mentioning who have no page yet |
| `gbrain pglite-repair` | — | Run `gbrain pglite-repair --help`. |
| `gbrain policy` | — | Subcommands: init, show, allow, ask, deny, edit, +2 more — When agents may send, spend, delete or sign up for you (advisory) |
| `gbrain post-upgrade` | — | Run `gbrain post-upgrade --help`. |
| `gbrain pricing` | — | Register model prices for cost caps (host only) |
| `gbrain profile` | — | Your own profile: facts saved with remember --facet |
| `gbrain projections` | — | Subcommands: drain — Rebuild queued text projections now [--json] |
| `gbrain propose` | — | Jobs your agent could take on, from what is already in the brain |
| `gbrain protocol` | — | MEMORY_VERBS v1: schemas, conformance certification, local usage stats + TTHW |
| `gbrain providers` | — | Run `gbrain providers --help`. |
| `gbrain prune-skill-revisions` | `--source-id` | Prune one bounded batch of expired shared-skill history. |
| `gbrain publish` | — | Shareable HTML (strips private data, optional AES-256) |
| `gbrain purchase-status` | `--purchase-id` | Where a purchase you asked for stands: waiting, confirmed by the shop, refused, at the bank, or not sure. |
| `gbrain put` | `--allow-empty`, `--allow-shrink`, `--content`, `--content-origin`, `--drop-timeline`, `--expected-revision`, `--force`, `--ingested-via`, `--reason`, `--refuse-lowering`, `--request-id`, `--slug`, `--source-id`, `--source-kind`, `--source-uri`, `--wait-ms` | Complete content REPLACES the whole page: read get_page include_content:true; its revision is expected_revision. |
| `gbrain put-pages` | `--pages`, `--refuse-lowering`, `--request-id`, `--source-id`, `--wait-ms` | Write up to 50 complete Markdown pages (8 MB total) in one call; use instead of put_page for more than 3 pages. |
| `gbrain put-skill` | `--description`, `--expected-revision`, `--files`, `--name`, `--pack-id`, `--private`, `--request-id`, `--requirements`, `--source-id`, `--source-incarnation`, `--triggers` | Publish a complete file-canonical skill revision with CAS and a durable receipt. |

### Q

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain quarantine` | — | Run `gbrain quarantine --help`. |
| `gbrain query` | `--adaptive-return`, `--autocut`, `--cross-modal`, `--cursor`, `--detail`, `--embedding-column`, `--expand`, `--explain`, `--explain-target`, `--fields`, `--image`, `--image-mime`, `--include-libraries`, `--include-meta`, `--lang`, `--libraries`, `--library-pins`, `--limit`, `--min-trust`, `--mode`, `--near-symbol`, `--offset`, `--query`, `--recency`, `--relational`, `--return-unit`, `--return-window`, `--salience`, `--since`, `--snippet-chars`, `--source-id`, `--source-ids`, `--symbol-kind`, `--token-budget`, `--types`, `--until`, `--walk-depth`, `--where` | Hybrid search for concept/landscape questions and people/companies/projects by topic; adds fact rows. |
| `gbrain questions` | — | Subcommands: pin, list, status, refresh, unpin — Pinned questions: cited answers kept current (owner-private) |

### R

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain rank-entities` | `--direction`, `--include-mentions`, `--limit`, `--link-type`, `--source-id`, `--types` | Rank pages by graph connections: the most-linked people, companies or other entities. |
| `gbrain rate` | `--answer-id`, `--pages`, `--rating` | Rate how useful an answer's retrieved evidence was, so this brain ranks better next time (zero LLM calls). |
| `gbrain recall` | — | Find saved facts |
| `gbrain reconcile-links` | — | Batch-recompute doc↔impl edges in one source |
| `gbrain reindex` | — | Run `gbrain reindex --help`. |
| `gbrain reindex-code` | — | Explicit code-page reindex (v0.20.0; --force re-chunks unchanged pages) |
| `gbrain reindex-frontmatter` | — | Run `gbrain reindex-frontmatter --help`. |
| `gbrain reindex-search-vector` | — | Recreate FTS triggers + backfill under $GBRAIN_FTS_LANGUAGE (default: the brain's) |
| `gbrain reinit-pglite` | — | Run `gbrain reinit-pglite --help`. |
| `gbrain relay` | — | Standalone isolated MCP relay surfaces (v1 & v2) |
| `gbrain remember` | `--claim-metric`, `--claim-period`, `--claim-unit`, `--claim-value`, `--content-origin`, `--entity`, `--expected-revision`, `--facet`, `--fact`, `--force`, `--infer-entity`, `--items`, `--kind`, `--promote-from-library`, `--provenance`, `--replaces`, `--request-id`, `--share`, `--source-id`, `--ttl`, `--valid-from`, `--visibility`, `--wait-ms` | Save {fact, provenance (required), `entity` (subject; recall needs it)} or items[]. |
| `gbrain remote` | — | Run `gbrain remote --help`. |
| `gbrain repair` | — | Preview/apply residual repairs (timeline, visibility, safe-chunks) |
| `gbrain repair-jsonb` | — | Run `gbrain repair-jsonb --help`. |
| `gbrain report` | — | Save timestamped report to brain/reports/ |
| `gbrain repos` | — | DEPRECATED alias for 'sources' (v0.19.0) |
| `gbrain request-purchase` | `--card-choice`, `--currency`, `--item`, `--next-button`, `--pay-button`, `--total`, `--url` | Ask the owner to pay for one thing with the card saved in GBrain. |
| `gbrain resolvers` | — | Run `gbrain resolvers --help`. |
| `gbrain restore` | `--detach`, `--expected-revision`, `--force`, `--request-id`, `--slug`, `--source-id` | Restore a soft-deleted page (clear deleted_at) and re-create its markdown file on disk (the counterpart to delete_page removing it; the result write_through field reports the outcome). |
| `gbrain retain-skill-revision` | `--hours`, `--name`, `--pack-id`, `--revision`, `--source-id`, `--source-incarnation` | Pin an exact shared-skill revision for up to 24 hours under a bounded operator quota. |
| `gbrain retrieval-upgrade` | — | Run `gbrain retrieval-upgrade --help`. |
| `gbrain revert` | `--expected-revision`, `--force`, `--reason`, `--request-id`, `--slug`, `--source-id`, `--version-id` | Restore a page to an earlier version from its history (a new revision; history is kept). |
| `gbrain routing-eval` | — | Run `gbrain routing-eval --help`. |
| `gbrain rules` | — | Subcommands: list, show, approve, check — Standing rules your agents load (also retire) |

### S

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain salience` | — | v0.29: pages ranked by emotional + activity salience |
| `gbrain schema` | — | Run `gbrain schema --help`. |
| `gbrain search` | `--cursor`, `--fields`, `--include-libraries`, `--include-meta`, `--libraries`, `--library-pins`, `--limit`, `--match`, `--min-trust`, `--mode`, `--offset`, `--query`, `--recency`, `--return-unit`, `--return-window`, `--salience`, `--since`, `--snippet-chars`, `--source-id`, `--source-ids`, `--token-budget`, `--types`, `--until`, `--where` | Cheap hybrid search, no LLM expansion, top 20: exact tokens, names, field values. |
| `gbrain search-by-image` | `--image-data`, `--image-mime`, `--image-path`, `--image-url`, `--limit`, `--offset`, `--query`, `--source-id` | Image-as-query retrieval. |
| `gbrain search-exact` | `--after`, `--case-sensitive`, `--limit`, `--max-seconds`, `--min-trust`, `--phrase`, `--slug-prefix`, `--source-id`, `--types` | Find every page containing a literal phrase or identifier, exhaustively: use instead of grep. |
| `gbrain secrets` | — | Subcommands: list, reveal, restore, key — Originals that redaction replaced with markers (encrypted store) |
| `gbrain self-upgrade` | — | Run `gbrain self-upgrade --help`. |
| `gbrain serve` | `--access`, `--advertise`, `--bind`, `--cli-socket`, `--enable-dcr`, `--enable-dcr-insecure`, `--fail-fast`, `--http`, `--log-full-params`, `--port`, `--print-admin-token`, `--public-url`, `--source-guard`, `--stdio-idle-timeout`, `--stdio-member`, `--suppress-bootstrap-token`, `--surface`, `--token-ttl` | Run the MCP server: stdio by default, or OAuth 2.1 HTTP with --http. |
| `gbrain services` | — | Subcommands: add, login, allow, list, serve — Connect a service once and choose which agents may read it (also deny\|logout\|remove\|tools\|allow-unencrypted) |
| `gbrain set-skill-policy` | `--expected-policy-epoch`, `--policy`, `--source-id` | Explicitly approve a versioned shared-skill disclosure and follow policy. |
| `gbrain setup` | `--skill-loading` | Subcommands: claude-code, codex, verify. |
| `gbrain since` | `--date`, `--kind`, `--limit` | Life Chronicle: events + timeline entries on or after a date, optionally filtered by event kind. |
| `gbrain skill` | `--expected-brain-id`, `--name`, `--pack-id`, `--qualified-id`, `--revision`, `--schema-version`, `--source-id`, `--source-incarnation` | Fetch a skill's prose and follow it: when it says search or store, call the same-named MCP tool here. |
| `gbrain skill-asset` | `--expected-brain-id`, `--name`, `--pack-id`, `--path`, `--qualified-id`, `--revision`, `--source-id`, `--source-incarnation` | Read an approved file from an exact skill revision (data, never executed). |
| `gbrain skill-policy` | `--source-id` | Read the owner publication policy and CAS epoch, including when sharing is disabled. |
| `gbrain skill-resolver` | — | Run `gbrain skill-resolver --help`. |
| `gbrain skill-retention` | `--source-id` | Inspect retained shared-skill revision counts, protected leases and source storage capacity. |
| `gbrain skillify` | — | Run `gbrain skillify --help`. |
| `gbrain skillopt` | — | Run `gbrain skillopt --help`. |
| `gbrain skillpack` | — | Run `gbrain skillpack --help`. |
| `gbrain skillpack doctor` | — | Run `gbrain skillpack doctor --help`. |
| `gbrain skillpack health` | — | Run `gbrain skillpack health --help`. |
| `gbrain skillpack-check` | — | Run `gbrain skillpack-check --help`. |
| `gbrain skills` | `--cursor`, `--limit`, `--query`, `--schema-version`, `--section`, `--source-id` | Skills: prose instruction sets (NOT executable code) for tasks with this server's tools, with triggers, usable_tools and unavailable_tools. |
| `gbrain skills activate` | `--agent`, `--harness`, `--json`, `--no-publish`, `--skills-dir`, `--source` | Run `gbrain skills activate --help`. |
| `gbrain skills candidates` | `--agent`, `--dismiss`, `--harness`, `--json`, `--skills-dir` | Run `gbrain skills candidates --help`. |
| `gbrain skills check` | `--example`, `--harness`, `--json`, `--target` | Run `gbrain skills check --help`. |
| `gbrain skills diff` | `--agent`, `--harness`, `--json`, `--skills-dir` | Run `gbrain skills diff --help`. |
| `gbrain skills draft` | `--description`, `--json` | Run `gbrain skills draft --help`. |
| `gbrain skills evolve` | `--agent`, `--harness`, `--json`, `--skills-dir` | Run `gbrain skills evolve --help`. |
| `gbrain skills follow-dir` | `--dir`, `--enroll`, `--json`, `--leave`, `--source`, `--sync`, `--yes` | Run `gbrain skills follow-dir --help`. |
| `gbrain skills hooks` | `--batch`, `--json` | Run `gbrain skills hooks --help`. |
| `gbrain skills hooks run` | — | Run `gbrain skills hooks run --help`. |
| `gbrain skills index` | `--bundled`, `--catalog`, `--claude-plugins`, `--dir`, `--from-json`, `--harness`, `--json`, `--routing`, `--scope`, `--session`, `--shadow` | Run `gbrain skills index --help`. |
| `gbrain skills index build` | — | Run `gbrain skills index build --help`. |
| `gbrain skills index remove` | — | Run `gbrain skills index remove --help`. |
| `gbrain skills index status` | — | Run `gbrain skills index status --help`. |
| `gbrain skills library` | `--json`, `--out` | Run `gbrain skills library --help`. |
| `gbrain skills personal-source` | `--disable`, `--enable`, `--json`, `--path`, `--revoke-source`, `--source`, `--yes` | Run `gbrain skills personal-source --help`. |
| `gbrain skills pin` | `--brief`, `--catalog`, `--class`, `--every-turn`, `--json`, `--line` | Run `gbrain skills pin --help`. |
| `gbrain skills pin add` | — | Run `gbrain skills pin add --help`. |
| `gbrain skills pin list` | — | Run `gbrain skills pin list --help`. |
| `gbrain skills pin remove` | — | Run `gbrain skills pin remove --help`. |
| `gbrain skills resolve` | `--catalog`, `--exclude`, `--expect-catalog`, `--explain-target`, `--fail-open`, `--harness`, `--input-json`, `--json`, `--load-hint`, `--min-match`, `--names-only`, `--previous`, `--reset-session`, `--session`, `--shadow`, `--shadow-log`, `--text`, `--top-gate`, `--top-k` | Run `gbrain skills resolve --help`. |
| `gbrain skills retire` | `--agent`, `--harness`, `--json`, `--no-publish`, `--skills-dir` | Run `gbrain skills retire --help`. |
| `gbrain skills save-dir` | `--agent`, `--harness`, `--json`, `--saver`, `--skill`, `--skills-dir` | Run `gbrain skills save-dir --help`. |
| `gbrain skills saved` | `--json`, `--pending`, `--saver` | Run `gbrain skills saved --help`. |
| `gbrain skills saves` | `--after`, `--harness`, `--json`, `--limit`, `--refresh` | Run `gbrain skills saves --help`. |
| `gbrain skills share` | `--agent`, `--approve`, `--dry-run`, `--expect-hash`, `--harness`, `--json`, `--list`, `--pack`, `--reason`, `--reject`, `--show`, `--skills-dir`, `--source`, `--status`, `--to`, `--yes` | Run `gbrain skills share --help`. |
| `gbrain skills undo` | `--agent`, `--force`, `--harness`, `--json`, `--no-publish`, `--skills-dir`, `--to` | Run `gbrain skills undo --help`. |
| `gbrain skills versions` | `--agent`, `--harness`, `--json`, `--skills-dir` | Run `gbrain skills versions --help`. |
| `gbrain skills-loop` | — | Run `gbrain skills-loop --help`. |
| `gbrain smoke-test` | — | Run `gbrain smoke-test --help`. |
| `gbrain sources` | — | Subcommands: list, add, remove, archive, restore, archived, +2 more. |
| `gbrain stats` | `--by`, `--collapse-aliases`, `--since` | Brain statistics (page count, chunk count, etc.) — remote callers see counters over the sources they can read, listed in counted_sources. |
| `gbrain status` | `--deadline-ms`, `--delete`, `--enable`, `--fast`, `--funnel`, `--json`, `--section` | One-screen operational snapshot: sync, cycle, locks, workers, queue and autopilot. |
| `gbrain storage` | — | Subcommands: status — Storage tier status and health |
| `gbrain storage-find` | `--limit`, `--query`, `--status`, `--store` | Find archived items on the storage shelf (files moved to B2, Supabase Storage, S3 and similar) by a plain phrase, such as "the October Gmail dataset". |
| `gbrain storage-get` | `--id` | Read one card from the storage shelf by id: what the item is, every stored copy (store, bucket, path, restic repository and snapshot, size, hash, when verified), the original path, why it was archived, the restore form (restore.skill and restore.args, run by the agent's own restore skill; cards carry no commands or credentials), past restores, who registered it, and its revision. |
| `gbrain storage-list` | `--limit`, `--offset`, `--on-source-machine`, `--status`, `--store` | List cards on the storage shelf, sorted by id, optionally filtered by store, status or whether a copy is still on the source machine. |
| `gbrain storage-register` | `--card` | Register a new card on the storage shelf after an archive is verified. |
| `gbrain storage-update` | `--expected-revision`, `--id`, `--patch`, `--restored-to`, `--restored-verified` | Change a card on the storage shelf: patch replaces the named top-level fields (validated like a new card), and restored_to records a restore (newest first; status becomes restored). |
| `gbrain sweep` | — | Run `gbrain sweep --help`. |
| `gbrain sync` | — | Git-to-brain incremental sync |
| `gbrain sync-brain-skills` | `--acknowledgment`, `--enrollment-epoch`, `--installation-id` | Get a complete authorized shared-skills view and optionally record an own issued-batch delivery acknowledgment. |
| `gbrain synthesize` | `--question`, `--since`, `--until` | [EXPENSIVE / SLOW: LLM calls] Cited answer to a broad question across pages. |

### T

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain tag` | `--expected-revision`, `--force`, `--request-id`, `--slug`, `--tag` | Add one tag to a page (idempotent). |
| `gbrain tags` | `--slug` | List the tags on one page. |
| `gbrain takes` | — | Run `gbrain takes --help`. |
| `gbrain takes-calibration` | `--bucket-size`, `--holder` | Calibration curve: resolved correct/incorrect bets binned by stated weight; observed vs predicted per bucket. |
| `gbrain takes-list` | `--active`, `--holder`, `--kind`, `--limit`, `--min-trust`, `--offset`, `--page-slug`, `--resolved`, `--sort-by` | List takes (typed/weighted/attributed claims) filtered by holder/kind/active/etc. |
| `gbrain takes-scorecard` | `--domain-prefix`, `--group-by`, `--holder`, `--min-n`, `--since`, `--until` | Calibration scorecard for resolved bets: counts, accuracy, Brier (correct ∨ incorrect only), partial_rate. |
| `gbrain takes-search` | `--limit`, `--min-trust`, `--query` | Keyword search across takes (pg_trgm similarity over claim text) |
| `gbrain telemetry` | — | Opt-in usage telemetry: off unless you say yes; show prints what is sent |
| `gbrain think` | — | Multi-hop cited synthesis across pages + takes + graph |
| `gbrain timeline` | `--after`, `--before`, `--limit`, `--min-trust`, `--since`, `--slug`, `--source-id`, `--source-ids`, `--until` | Get timeline entries for a page, optionally filtered by date window. |
| `gbrain timeline-add` | `--date`, `--detail`, `--expected-revision`, `--force`, `--request-id`, `--slug`, `--source`, `--summary`, `--wait-ms` | Append a dated timeline entry (replays no-op; Timeline section needs no call). |
| `gbrain transcripts` | — | v0.46: import & audit agent session logs (local-only) |
| `gbrain trust` | — | Run `gbrain trust --help`. |

### U

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain unlink` | `--from`, `--link-source`, `--link-type`, `--request-id`, `--to` | Remove a link between two pages (optionally only one link_type or link_source). |
| `gbrain untag` | `--expected-revision`, `--force`, `--request-id`, `--slug`, `--tag` | Remove one tag from a page. |
| `gbrain upgrade` | — | Self-update |
| `gbrain usage` | — | Box-local multi-harness usage, spend, and prompt-cache ledger (~/.gbrain/usage.sqlite) |

### V

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain value` | — | What your brain holds and has done for you, as counts |
| `gbrain volunteer-context` | `--days`, `--max-pages`, `--min-confidence`, `--min-trust`, `--prior-context`, `--session-id`, `--source-ids`, `--stats`, `--turn`, `--window` | Push-based context: volunteer brain pages relevant to a rolling conversation window WITHOUT being asked. |

### W

| Command | Flags | Summary |
| --- | --- | --- |
| `gbrain waiting` | — | Who is waiting on you, what you promised, context to respond |
| `gbrain wakeshift` | — | Run `gbrain wakeshift --help`. |
| `gbrain wanted` | `--count-only`, `--limit`, `--offset`, `--source-id` | Link targets that have no page yet, most-referenced first: each was written as a link but its page does not exist, so no edge exists. |
| `gbrain watch` | — | Push-based context: pipe conversation turns in, volunteered brain pages stream out (#2095) |
| `gbrain whoami` | — | Your identity: transport, scopes and, over OAuth, client, source_id and federated_read. |
| `gbrain whois` | `--query`, `--source-id`, `--types` | Exact identity lookup: entity pages whose email, phone, title or declared alias equals an email address, phone number or name, ignoring case, accents and quotes; phones compare in one canonical form (+, country code, digits). |
| `gbrain whoknows` | — | Run `gbrain whoknows --help`. |
| `gbrain works` | — | Manage first-party published works catalog (alias: published-works) |
| `gbrain write-conflicts` | `--cursor`, `--limit`, `--source-id` | Pages whose writes keep ending in a source_changed conflict, grouped by slug. |
| `gbrain write-request` | `--applied`, `--request-id` | Your write's receipt by request_id (after write_pending or a lost reply). |
| `gbrain write-requests` | `--before`, `--limit`, `--source-id` | Your write receipts in one source, newest first (for a lost request_id). |

## Contracted JSON fields

| Command | Field |
| --- | --- |
| `gbrain bundled-skill --json` | `.skills_root` |
| `gbrain skills resolve --json` | `.block` |
| `gbrain skills resolve --json` | `.no_skill` |
| `gbrain skills resolve --json` | `.suggestions[].id` |

## Config key namespaces

All 618 contracted configuration keys grouped by namespace (read/write via `gbrain config get <key>` and `gbrain config set <key> <value>`; full list in [`docs/contracts/public-surface.json`](contracts/public-surface.json)).

| Namespace | Keys |
| --- | ---: |
| (top-level) | 47 |
| `access.*` | 6 |
| `agent.*` | 7 |
| `ai.*` | 2 |
| `apple.*` | 1 |
| `apple_contacts.*` | 6 |
| `autopilot.*` | 1 |
| `backup.*` | 3 |
| `brain.*` | 2 |
| `chronicle.*` | 6 |
| `consent.*` | 2 |
| `content_sanity.*` | 8 |
| `context.*` | 6 |
| `conversation_parser.*` | 1 |
| `cycle.*` | 25 |
| `dedupe.*` | 3 |
| `derive.*` | 1 |
| `doctor.*` | 4 |
| `dream.*` | 41 |
| `embed.*` | 6 |
| `emotional_weight.*` | 2 |
| `entity.*` | 4 |
| `entity_identity.*` | 1 |
| `episodes.*` | 5 |
| `eval.*` | 2 |
| `extraction.*` | 1 |
| `facts.*` | 21 |
| `feedback.*` | 9 |
| `fences.*` | 5 |
| `fts.*` | 1 |
| `generations.*` | 6 |
| `google.*` | 1 |
| `google_contacts.*` | 1 |
| `gskills.*` | 1 |
| `health.*` | 1 |
| `hooks.*` | 1 |
| `identity.*` | 1 |
| `import.*` | 2 |
| `ingestion.*` | 5 |
| `integrations.*` | 1 |
| `learning.*` | 1 |
| `ledger.*` | 1 |
| `libraries.*` | 6 |
| `line_grammar.*` | 3 |
| `link_resolution.*` | 2 |
| `loops.*` | 5 |
| `maintenance.*` | 3 |
| `mcp.*` | 17 |
| `memory.*` | 10 |
| `memory_moment.*` | 5 |
| `mentions.*` | 9 |
| `migrate.*` | 1 |
| `models.*` | 25 |
| `oauth.*` | 2 |
| `orphans.*` | 2 |
| `pages.*` | 3 |
| `people.*` | 3 |
| `persistence.*` | 48 |
| `planner.*` | 2 |
| `pricing.*` | 1 |
| `proposals.*` | 6 |
| `propose.*` | 8 |
| `purge.*` | 1 |
| `push.*` | 1 |
| `put_page.*` | 1 |
| `recall.*` | 3 |
| `rules.*` | 1 |
| `schema.*` | 1 |
| `search.*` | 99 |
| `secrets.*` | 2 |
| `self_upgrade.*` | 11 |
| `serve.*` | 2 |
| `shared_skills.*` | 5 |
| `skillopt.*` | 4 |
| `skillpack.*` | 1 |
| `skills.*` | 10 |
| `sources.*` | 4 |
| `spend.*` | 1 |
| `storage.*` | 1 |
| `sync.*` | 27 |
| `takes.*` | 3 |
| `think.*` | 6 |
| `transcripts.*` | 10 |
| `trust.*` | 2 |
| `value.*` | 1 |
| `versions.*` | 2 |
| `visibility.*` | 1 |
| `wanted_pages.*` | 2 |
| `write_gate.*` | 3 |
| `writer.*` | 1 |

## Exit codes

Summary of all 1123 registered error codes in [`docs/contracts/public-surface.json`](contracts/public-surface.json). See [error codes guide](guides/error-codes.md) and [error codes catalog](reference/error-codes-catalog.md) for per-code recovery guidance.

| Exit code | Count | Registered codes |
| ---: | ---: | --- |
| 0 | 3 | `maintenance_disabled`, `maintenance_owned_by_autopilot`, `maintenance_owned_by_serve` |
| 1 | 1016 | `absent_from_worktree`, `access_command_failed`, `access_denied_test_user`, `access_env_missing`, `access_identity_unavailable`, +1011 more |
| 2 | 53 | `creds_already_exists`, `creds_env_missing`, `creds_input_invalid`, `creds_secret_empty`, `creds_stdin_tty`, +48 more |
| 3 | 28 | `access_labelled_only_owner`, `bulk_purge_aborted`, `confirmation_required`, `custody_unprotected_loss`, `downgrade_blocked_deferred_writes`, +23 more |
| 4 | 1 | `push_unconfirmed` |
| 10 | 1 | `write_pending` |
| 11 | 6 | `atom_drain_incomplete`, `episodes_partial`, `generation_fenced`, `generation_live_conflict`, `graduation_drain_timeout`, `library_index_interrupted` |
| 12 | 4 | `maintenance_backpressure`, `write_capacity_backpressure`, `write_quota_exhausted`, `write_quota_insufficient` |
| 13 | 1 | `pending_verify` |
| 14 | 1 | `bootstrap_cleanup_pending` |
| 16 | 1 | `host_upgrade_required` |
| 17 | 1 | `doctor_alert_act` |
| 18 | 1 | `doctor_alert_unknown` |
| 69 | 1 | `serve_unhealthy_exit` |
| 75 | 2 | `graduation_in_progress`, `migrations_running` |
| 124 | 1 | `timeout` |
| 130 | 2 | `interrupted`, `seed_interrupted` |
