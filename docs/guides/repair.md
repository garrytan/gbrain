# Repair residual damage with `gbrain repair`

`gbrain doctor` detects residual damage it cannot fix automatically (database-only timeline history, missing derived visibility, unsealed chunks, held sync files, and migration residuals). `gbrain repair` fixes these **preview-first**: every run is read-only unless you pass `--apply`.

- **Automatic kinds** run with `gbrain repair --all --apply` or `gbrain doctor --remediate --yes --include-repairs --expect <plan_hash>`.
- **Explicit-only kinds** (such as `file-drift`, `frontmatter`, `stale-atoms`, `extractor-facts`, `redacted-facts`, `slug-spelling`, `stuck-recovery`) run only when named explicitly, and require `--expect <hash>` from their preview.
- **Full per-kind runbooks, walkthroughs, and refusal details:** [Repair runbook and refusal reference](../reference/repair-runbook.md).

**Say to your agent:** *"Doctor says some timeline history is only in the database. Show me what `gbrain repair` would change, then apply it."*

## Preview first

```bash
gbrain repair                    # preview every automatic kind
gbrain repair timeline           # preview one kind
gbrain repair --json             # machine-readable preview
```

Each preview prints scope, up to 10 sample `source:slug` items, named residual counters, estimated journal and embedding cost, journal capacity against the 90% stop line, and the exact `apply:` command (preserving `--source` and `--no-embed`; re-pass `--limit` if you previewed a bounded batch).

## Apply

```bash
gbrain repair timeline --apply
gbrain repair visibility --apply                # all classes, or one window below
gbrain repair safe-chunks --apply [--no-embed]
gbrain repair contextual-mode --apply
gbrain repair request-indexes --apply
gbrain repair google-file-modes --apply         # explicit-only
gbrain repair --all --apply                     # every automatic kind in order
```

For large brains, apply `visibility` one previewed window at a time (`--class facts|events|aliases|lineage`, `--slug <slug>`, `--slugs-file <file>`, `--readers <list|none>`, all with `--apply --expect <hash>`). Every visibility edit is label-only and keeps the page's trust tier. <a id="propose-readers"></a>On multi-person brains, `gbrain repair visibility --propose [--source <id>]` generates per-reader-set slug files from matched member emails without mutating anything. Full semantics: [Visibility apply semantics](../reference/repair-runbook.md#visibility-apply-semantics).

## Repair kinds at a glance

<a id="what-each-kind-fixes"></a>Every kind below links directly to its full commands, residuals, and edge cases in [Repair runbook](../reference/repair-runbook.md#per-kind-runbooks):

| Kind / topic | Mode | Doctor check | Runbook |
|---|---|---|---|
| `timeline`, <a id="timeline-comments"></a>`timeline-comments`, <a id="timeline-order"></a>`timeline-order` | Auto / Explicit | `timeline_history` | [Timeline comments](../reference/repair-runbook.md#timeline-comments) · [Timeline order](../reference/repair-runbook.md#timeline-order) |
| `visibility`, <a id="private-labels-over-stamped-access-private"></a>`private-labels`, <a id="open-facts-saved-private-before-the-world-default"></a>`open-facts` | Auto / Explicit | `derived_visibility` | [Private labels](../reference/repair-runbook.md#private-labels-over-stamped-access-private) · [Open facts](../reference/repair-runbook.md#open-facts-saved-private-before-the-world-default) |
| `safe-chunks`, `contextual-mode`, `planner-stats`, `attribution-backfill` | Auto | `safe_index_pending`, `contextual_retrieval_coverage`, `planner_stats_stale` | [Per-kind runbooks](../reference/repair-runbook.md#per-kind-runbooks) |
| <a id="request-indexes"></a>`request-indexes`, <a id="request-growth"></a>`request-growth`, <a id="receipt-compaction"></a>`receipt-compaction` | Auto | `persistence_request_indexes`, `persistence_capacity` | [Request indexes](../reference/repair-runbook.md#request-indexes) · [Request growth](../reference/repair-runbook.md#request-growth) · [Receipt compaction](../reference/repair-runbook.md#receipt-compaction) |
| <a id="projection-drain"></a>`projections drain`, <a id="embed-backfill-stalled"></a>`embed-backfill`, <a id="embedding-key-source"></a>`embedding-key-source` | Auto / CLI | `text_projection_readiness`, `partial_embedding` | [Projection drain](../reference/repair-runbook.md#projection-drain) · [Provider key source](../reference/repair-runbook.md#embedding-key-source) |
| <a id="missing-tables"></a>`missing-tables`, <a id="orphan-children"></a>`orphan-children` | Explicit | `schema_missing_tables`, `child_table_orphans` | [Missing tables](../reference/repair-runbook.md#missing-tables) · [Orphan children](../reference/repair-runbook.md#orphan-children) |
| <a id="segmented-mirror"></a>`segmented-mirror`, <a id="segmented-tiling"></a>`segmented-tiling`, <a id="secret-spans"></a>`secret-spans` | Explicit | `segmented_tiling` | [Segmented mirror](../reference/repair-runbook.md#segmented-mirror) · [Segmented tiling](../reference/repair-runbook.md#segmented-tiling) · [Secret spans](../reference/repair-runbook.md#secret-spans) |
| <a id="connector-checkpoints"></a>`connector-checkpoints`, <a id="connector-held-items"></a><a id="repair-connector-symptoms"></a>`connector-held-items`, <a id="outside-content-fences"></a>`outside-content-fences` | Auto / Explicit | `connector_checkpoints`, `outside_content_fences` | [Connector checkpoints](../reference/repair-runbook.md#connector-checkpoints) · [Held items](../reference/repair-runbook.md#connector-held-items) · [Outside fences](../reference/repair-runbook.md#outside-content-fences) |
| <a id="take-supersession"></a>`take-supersession`, <a id="accepted-takes"></a>`accepted-takes`, <a id="overwritten-edits"></a>`overwritten-edits`, <a id="provenance"></a>`provenance` | Auto / Explicit | `sync_overwritten_db_edits`, `provenance_stamp_drift` | [Take supersession](../reference/repair-runbook.md#take-supersession) · [Accepted takes](../reference/repair-runbook.md#accepted-takes) · [Overwritten edits](../reference/repair-runbook.md#overwritten-edits) · [Provenance](../reference/repair-runbook.md#provenance) |
| <a id="orphan-bindings"></a>`orphan-bindings`, <a id="former-binding-effects"></a>`former-binding-effects`, <a id="managed-sync-orphans"></a>`managed-sync-orphans`, <a id="content-receipt-root"></a>`content-receipt-root`, <a id="stuck-recovery"></a>`stuck-recovery` | Explicit | `orphan_persistence_bindings`, `sync_failures`, `sync_freshness` | [Orphan bindings](../reference/repair-runbook.md#orphan-bindings) · [Managed sync orphans](../reference/repair-runbook.md#managed-sync-orphans) · [Content receipt root](../reference/repair-runbook.md#content-receipt-root) · [Stuck recovery](../reference/repair-runbook.md#stuck-recovery) |
| <a id="frontmatter-keys"></a>`frontmatter-keys`, <a id="aliases"></a>`aliases`, <a id="contact-rows"></a>`contact-rows`, <a id="calls-not-scoped"></a>`calls-not-scoped` | Auto / Explicit | `stale_frontmatter_keys`, `dangling_aliases` | [Frontmatter keys](../reference/repair-runbook.md#frontmatter-keys) · [Aliases](../reference/repair-runbook.md#aliases) · [Contact rows](../reference/repair-runbook.md#contact-rows) |
| <a id="ghost-pages"></a><a id="ghost-pages-skill-paths"></a>`ghost-pages`, <a id="uncommitted-deletions"></a>`uncommitted-deletions`, <a id="rows-behind"></a>`rows-behind`, <a id="legacy-twins"></a>`legacy-twins`, <a id="origin-twins"></a>`origin-twins`, <a id="moved-pages"></a>`moved-pages`, <a id="slug-path-mismatch"></a>`slug-path-mismatch`, <a id="rename-identity"></a>`rename-identity`, <a id="slug-spelling"></a>`slug-spelling` | Explicit | `ghost_pages`, `uncommitted_sync_deletions`, `sync_rows_behind_checkpoint`, `rename_identity_downgrades`, `legacy_slug_spellings` | [Ghost pages](../reference/repair-runbook.md#ghost-pages) · [Uncommitted deletions](../reference/repair-runbook.md#uncommitted-deletions) · [Rows behind](../reference/repair-runbook.md#rows-behind) · [Legacy twins](../reference/repair-runbook.md#legacy-twins) · [Moved pages](../reference/repair-runbook.md#moved-pages) · [Slug spelling](../reference/repair-runbook.md#slug-spelling) |
| <a id="stale-atoms"></a>`stale-atoms`, <a id="atoms-restore"></a>`atoms-restore`, <a id="atom-fence-rows"></a>`atom-fence-rows`, <a id="generations"></a>`generations`, <a id="lost-fence-rows"></a><a id="fence-absent"></a>`lost-fence-rows` | Explicit | `atom_provenance_drift`, `generation_held` | [Stale atoms](../reference/repair-runbook.md#stale-atoms) · [Atoms restore](../reference/repair-runbook.md#atoms-restore) · [Generations](../reference/repair-runbook.md#generations) · [Lost fence rows](../reference/repair-runbook.md#lost-fence-rows) |
| <a id="extractor-facts"></a>`extractor-facts`, <a id="unwithdrawn-facts"></a>`unwithdrawn-facts`, <a id="purged-page-facts"></a>`purged-page-facts`, <a id="purged-change-reasons"></a>`purged-change-reasons`, <a id="conversation-labels"></a>`conversation-labels`, <a id="captured-facts"></a>`captured-facts`, <a id="agent-session-facts"></a>`agent-session-facts`, <a id="redacted-facts"></a>`redacted-facts`, <a id="loop-facts"></a>`loop-facts`, <a id="ontology-facts"></a>`ontology-facts`, <a id="facts-rehome"></a>`facts-rehome`, <a id="facts-home"></a>`facts-home`, <a id="consolidate-ties"></a>`consolidate-ties`, <a id="duplicate-facts"></a>`duplicate-facts`, <a id="fact-claim-dates"></a>`fact-claim-dates`, <a id="failed-writes"></a>`failed-writes`, <a id="split-facts"></a>`split-facts` | Explicit | `facts_redaction_marker`, `loop_facts_drift`, `fact_bulk_dates`, `unwithdrawn_facts`, `duplicate_facts` | [Extractor facts](../reference/repair-runbook.md#extractor-facts) · [Unwithdrawn facts](../reference/repair-runbook.md#unwithdrawn-facts) · [Redacted facts](../reference/repair-runbook.md#redacted-facts) · [Duplicate facts](../reference/repair-runbook.md#duplicate-facts) · [Failed writes](../reference/repair-runbook.md#failed-writes) |
| <a id="url-clone-fences"></a>`url-clone-fences`, <a id="url-source-origin"></a>`url-source-origin` | Explicit | `url_source_origin` | [URL clone fences](../reference/repair-runbook.md#url-clone-fences) · [URL source origin](../reference/repair-runbook.md#url-source-origin) |
| <a id="file-drift"></a><a id="file-drift-globs"></a><a id="file-drift-since"></a><a id="file-drift-newer"></a><a id="file-drift-past-losses"></a><a id="deleted-canonical-files"></a><a id="file-drift-unknown"></a><a id="file-drift-held"></a><a id="file-drift-restored"></a><a id="file-drift-compare"></a><a id="file-drift-compare-mirror"></a><a id="whole-class"></a><a id="file-drift-kept-newer"></a><a id="mirror-keep-deleted"></a><a id="file-drift-provenance"></a><a id="apply-held-deletions"></a><a id="file-drift-keep-db"></a>`file-drift` | Explicit | `maintenance_write_drift` | [File drift](../reference/repair-runbook.md#file-drift) |
| <a id="held-files"></a><a id="content-lane"></a>`held-files`, <a id="frontmatter"></a>`frontmatter`, <a id="fences"></a><a id="fence-repair-during-a-sync"></a><a id="owner-reasons"></a>`fences`, <a id="unindexed-files"></a>`unindexed-files` | Explicit | `git_held_files`, `unindexed_files` | [Held files walkthrough](../reference/repair-runbook.md#held-files) · [Frontmatter](../reference/repair-runbook.md#frontmatter) · [Fences walkthrough](../reference/repair-runbook.md#fences) · [Unindexed files](../reference/repair-runbook.md#unindexed-files) |

## Resume, capacity stop, and where it runs

- **Resumable:** progress saves after each committed page under `(kind, brain, sources)`, and request IDs are deterministic, so rerunning the same command resumes cleanly (including `--limit` batches). Set per-write wait with `--wait <seconds>`, `GBRAIN_WRITE_WAIT_MS`, or `persistence.write_wait_ms` (default 30 s).
- <a id="capacity-stop"></a>**Capacity stop:** journaled kinds (`timeline`, `visibility`) stop before crossing 90% of per-principal or brain request-ID / receipt-byte limits and print the exact `gbrain config set persistence.limits.*` command if you choose to raise it ([limits](concurrent-writes.md#bounded-admission-and-retention)). `safe-chunks` and `contextual-mode` take no journal admission.
- **Brain host only:** `gbrain repair` runs on the machine holding the database; thin clients refuse before mutating anything.
- **Verify:** run `gbrain doctor --json` (or `gbrain repair <kind>` — expect 0 items remaining).

## Run repairs through doctor

<a id="run-repairs-through-doctor"></a>Preview every repair step and its cost first, then apply with the printed `plan_hash` and spend cap:

```bash
gbrain doctor --remediation-plan --json
gbrain doctor --remediate --yes --include-repairs --expect <plan_hash> --max-usd 5
```

With `--json`, each finding is classified as `cleared`, `pending`, `consent_required` (needs `--include-repairs`), `operator_required` (manual host action), `explicit_kind_required` (run named `gbrain repair <kind>`), or `unsupported`. Exit `0` means no automatically repairable finding remains; `1` means a repairable finding remains, failed, or hit budget; `2` means unreachable score target or refused resume.

### Doctor budgets

<a id="doctor-budgets"></a>Checks run ops-first, then cheap incident checks, then full scans. Per-check budget is `doctor.entry_budget_ms` (default 15 s); non-interactive `gbrain doctor --json` caps overall runtime at `doctor.default_budget_ms` (default 90 s; `--budget-ms 0` disables). Checks past budget report `details.health: "unknown"` and print `gbrain doctor --only <check> --budget-ms N --json`.

## Recover after an upgrade

<a id="recover-after-upgrading-to-this-release"></a><a id="repair-upgrade-symptoms"></a><a id="fix-wave-6"></a><a id="repair-recall-symptoms"></a><a id="fix-wave-5"></a><a id="repair-runtime-symptoms"></a><a id="repair-migration-symptoms"></a>
1. Run `gbrain post-upgrade` (read-only; prints an `[AGENT]` banner when checks need attention).
2. Preview: `gbrain doctor --remediation-plan`. Review steps and estimated spend with the user.
3. Apply: `gbrain doctor --remediate --yes --include-repairs --max-usd <n> --expect <plan_hash>`.

For version-specific symptom tables (v0.60.30.0 / v0.60.28.0 / v0.60.20.0), see [Upgrade symptom tables](../reference/repair-runbook.md#recover-after-an-upgrade-symptom-tables).

## Refusals, setup notices, and runbook index

Every refusal, setup notice, recorded-time code, and maintenance procedure below resolves here and links to its full entry in [Repair runbook](../reference/repair-runbook.md):

| Section / anchor | Summary | Runbook section |
|---|---|---|
| <a id="quarantine-self-captured-corpus-files"></a>Self-captured corpus quarantine | Isolate agent-captured corpus files from active recall | [Quarantine self-captured corpus files](../reference/repair-runbook.md#quarantine-self-captured-corpus-files) |
| <a id="stale-queued-embedding-effects"></a>Stale queued embedding effects | Clear or inspect stuck embedding effects | [Stale queued embedding effects](../reference/repair-runbook.md#stale-queued-embedding-effects) |
| <a id="coverage-from"></a><a id="coverage-gap"></a><a id="clock-mismatch"></a><a id="known-as-of-unproven"></a>Recorded-time reads | `known_as_of` coverage, gaps, clock mismatch, weekly change diff | [Recorded-time reads](../reference/repair-runbook.md#recorded-time-reads) |
| <a id="explicit-only-repair-kinds"></a><a id="preview-changed"></a><a id="recovery-bundle-unsupported"></a><a id="recovery-prior-stage-unavailable"></a><a id="recovery-large-file-unsupported"></a><a id="recovery-choice-refused"></a><a id="recovery-effect-unsupported"></a><a id="legacy-job-authority"></a><a id="legacy-jobs-active"></a><a id="legacy-job-selection-invalid"></a><a id="projection-owner-resident"></a><a id="page-projection-conflict"></a><a id="file-removed-during-scan"></a><a id="fix-not-writable"></a>Repair refusal codes | `explicit_kind_required`, `preview_changed`, stuck-recovery, legacy-job, projection, and lint refusals | [Repair refusal codes](../reference/repair-runbook.md#repair-refusal-codes) |
| <a id="setup-refusals"></a><a id="setup-harness-unsupported"></a><a id="setup-owner-conflict"></a><a id="setup-hosted-connection"></a><a id="turn-hook-not-loaded"></a><a id="hook-session-cwd"></a>Setup refusals | Harness wiring refusals (`live_serve`, `unowned_entry`, hosted connection, turn hooks) | [Setup refusals](../reference/repair-runbook.md#setup-refusals) |
| <a id="connection-notices"></a><a id="grant-blocked-operations"></a><a id="hidden-tool-content"></a>Connection notices | Grant-blocked operations and hidden tool content notices | [Connection notices](../reference/repair-runbook.md#connection-notices) |
| <a id="identity-backfill"></a>Identity backfill | `gbrain identity backfill` preview-first owner attribution | [Identity backfill](../reference/repair-runbook.md#identity-backfill) |

## Related

- [Write refusal reasons](write-refusals.md) — what a refused write means and the recovery command
- [Concurrent writes and durable receipts](concurrent-writes.md) — receipts, retries, and capacity limits
- [v0.60.5.0 upgrade steps](../../skills/migrations/v0.60.5.0.md) — backup-first upgrade steps for brains older than v0.60.5.0
- [Topologies: claim and activate runbook](../architecture/topologies.md#claim-and-activate-runbook) — quiescence checklist and writer admin lock
