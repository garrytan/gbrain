/**
 * Engine graduation state inventory: every relation of the public schema on
 * either engine maps to exactly one class (deny by default). The relation set,
 * the copy order and the FK closure are read from the live catalog, never
 * hand-maintained; test/graduation-inventory.test.ts fails when a migration
 * adds a relation without a row here.
 */
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { LATEST_VERSION } from '../migrate.ts';
import { CHUNK_FTS_SEED_CONFIG_KEYS } from '../search/chunk-fts-config.ts';
import { VECTOR_HALFVEC_SEED_CONFIG_KEYS } from '../search/vector-halfvec-index.ts';
import type { ColumnTransform, Inventory, InventoryClass, InventoryEntry, LossKind } from './engine-graduation.types.ts';

type EngineKind = 'pglite' | 'postgres';
type InventoryEngines = InventoryEntry['engines'];

// The Rust engine stores no relation yet, so every row says rust: false; a row that names its engines names all three.
const BOTH: InventoryEngines = { pglite: true, postgres: true, rust: false };

function entry(relation: string, cls: InventoryClass, lossKind: LossKind, reason: string,
  extra: { kind?: 'table' | 'view'; engines?: InventoryEngines; transforms?: ColumnTransform[]; rowFilter?: string } = {}): InventoryEntry {
  return {
    relation, kind: extra.kind ?? 'table', class: cls, engines: extra.engines ?? BOTH, lossKind,
    transforms: extra.transforms ?? [], ...(extra.rowFilter ? { rowFilter: extra.rowFilter } : {}), reason,
  };
}
const carry = (relation: string, lossKind: LossKind, reason: string, extra?: Parameters<typeof entry>[4]) => entry(relation, 'carry', lossKind, reason, extra);

const ACTIVE_JOB = "status = 'active'";
const ORPHAN_EFFECT = "state IN ('queued','running','failed')";

export const GRADUATION_INVENTORY: Inventory = {
  version: 1,
  entries: [
    carry('access_group_members', 'security', 'Group membership behind readable_by group:<id> grants; without it carried pages would resolve readers differently.'),
    carry('access_groups', 'security', 'Access groups that readable_by names; carried so grants keep meaning the same people.'),
    carry('access_member_links', 'security', 'Links from attested outside identities (QM actors) to brain members; dropping them would unlink every attested person.'),
    carry('access_handovers', 'security', 'Each member handover with the readers it moved; dropping them would lose the record undo restores and the commit ids of the rule writes.'),
    carry('access_member_sources', 'security', 'Personal sources bound to their members; dropping them would let every attested person read every member\'s personal source.'),
    carry('access_members', 'security', 'Brain members that readable_by member:<id> names, with each declared email; carried so per-page readers stay the same people.'),
    carry('access_pending_coverage', 'security', 'Prefixes that read as nobody while a narrowing stamps or a policy file is invalid; dropping them would reveal pages.'),
    carry('access_policy_migrations', 'operational', 'In-flight folder-policy store switches (git and database) and their receipts.'),
    carry('access_policy_revisions', 'security', 'Folder-policy revision history: desired rules, change class, proposer and approver.'),
    carry('access_policy_state', 'security', 'One row per source with a folder policy; the lock row access_rules and its history hang off.'),
    carry('access_read_log', 'operational', 'Member and audience read audit (who read which page ids, kept a year); dropping it would lose the record of who read what.'),
    carry('access_rules', 'security', 'Applied folder rules that pages.folder_rule_ids names; on a repo-less source they are the record.'),
    carry('access_tokens', 'security', 'Legacy bearer tokens and their unified grant columns; token hashes keep authorizing on the target.'),
    carry('action_intents', 'user_data', 'Cross-harness continuity action intents, approval CAS tuples, and commit receipts (Cut C idempotency and duplicate-effect authority).'),
    carry('belief_commit_marks', 'user_data', 'Belief ledger post-commit observations; without them carried events would read as unproven (W2 visibility).'),
    carry('belief_events', 'user_data', 'The belief ledger: recorded history Markdown cannot rebuild; event keys carry no ids, and the id order and sequence carry verbatim.'),
    carry('belief_page_lifetimes', 'user_data', 'Belief ledger page identities; event keys name these lifetimes.'),
    carry('belief_redactions', 'user_data', 'Belief ledger purge suppressions; dropping them would let a later append write purged text back.'),
    carry('belief_retier_manifest', 'user_data', 'Per-subject manifests behind bulk trust.retiered events.'),
    carry('budget_ledger', 'operational', 'Daily resolver spend totals; admission keeps counting today\'s spend.'),
    carry('calibration_profiles', 'user_data', 'Published calibration profiles per holder.'),
    carry('chat_usage_log', 'operational', 'Chat model usage and cost log.'),
    carry('chronicle_judge_reservations', 'operational', 'Rolling 24-hour paid judge-call counter; dropping it would reopen the daily cap.'),
    carry('chronicle_page_state', 'user_data', 'Chronicle extraction ledger: paid work already done per page revision.'),
    carry('code_edges_chunk', 'user_data', 'Code graph edges between chunks (keyed by chunk id, which carries).'),
    carry('code_edges_symbol', 'user_data', 'Code graph edges to unresolved symbols.'),
    carry('config', 'user_data', 'Brain settings, including the embedding column registry; the engine name and schema version stay each engine\'s own.',
      { rowFilter: `key NOT IN (${['engine', 'version', 'graduation.deferred_indexes', 'schema.replay_fingerprint', ...CHUNK_FTS_SEED_CONFIG_KEYS, ...VECTOR_HALFVEC_SEED_CONFIG_KEYS].map(k => `'${k}'`).join(',')})` }),
    carry('core_edit_notices', 'user_data', 'Remote edits to always-loaded core pages awaiting the owner\'s review (gbrain core diff/ack); dropping them would hide unreviewed edits.'),
    carry('content_chunks', 'user_data', 'Chunks with embeddings (paid work), vectors carried as text at the source typmod.'),
    carry('context_volunteer_events', 'operational', 'Push-context telemetry.'),
    carry('conversation_publication_clock', 'operational', 'Conversation facts publication clock: per conversation page, a counter every committed facts publication advances; without it a frozen extraction read before a later publication could publish over it.'),
    carry('conversation_parser_llm_cache', 'operational', 'Paid LLM parse cache; rebuilding spends money.'),
    carry('decide_calibrations', 'user_data', 'System One slot qualifications (paid calibration results).'),
    carry('decide_proposals', 'user_data', 'Supersession proposals and the user\'s decisions on them.'),
    carry('decide_review_proposals', 'user_data', 'Review-lane proposals (withdraw and duplicate kinds) and the owner\'s decisions on them.'),
    carry('decide_review_queue', 'operational', 'Durable review-lane work with its retry schedule; dropping it would skip queued withdrawals.'),
    carry('decide_spend', 'operational', 'System One spend log.'),
    carry('decide_state', 'operational', 'System One sweep cursors and slot state.'),
    carry('decide_sweep_deferred', 'operational', 'Deferred System One sweep work with its schedule.'),
    carry('decision_receipts', 'user_data', 'Durable System One decision receipts.'),
    carry('derivation_inputs', 'user_data', 'Derivation dependency edges (#5575); purge needs them to find artifacts derived from purged content.'),
    carry('derived_generation_activations', 'operational', 'Managed generation activations (GBRA-161 PR 1b): each admitted activation, its members and whether it activated; resume and the orphan listing read it.'),
    carry('derived_generation_attempts', 'operational', 'Generation attempt counters per hold identity (GBRA-161): three terminal failures hold the result attempts_exhausted.'),
    carry('derived_generation_items', 'user_data', 'Generation ledger items (GBRA-161): which derived items each generation owns, with the bounded preimages a restore republishes.'),
    carry('derived_generation_valve', 'operational', 'Generation retirement valve counters per run window (GBRA-161).'),
    carry('derived_generations', 'user_data', 'Generation ledger (GBRA-161): the live, superseded and held generations of each derived key; restore and release-held read it.'),
    carry('dream_synthesis_completions', 'user_data', 'Dream synthesis idempotency ledger.'),
    carry('dream_verdicts', 'operational', 'Paid dream triage verdict cache.'),
    carry('drift_decisions', 'user_data', 'Take drift decisions and when they were applied.'),
    carry('entity_identities', 'user_data', 'Established entity identities.'),
    carry('entity_identity_reviews', 'user_data', "The owner's duplicate-people decisions: the record on a brain with no repository, else the projection of the committed decision files."),
    carry('episode_enrollments', 'security', 'Dedicated project scope, reader policy, revocation and import checkpoints. Live file paths stay on the enrolling host.'),
    carry('episode_evidence', 'user_data', 'Opted-in engineering observations and their original expiry boundaries.'),
    carry('episode_replay_seals', 'security', 'Opaque closed locators prevent previously expired evidence from being admitted again.'),
    carry('episode_source_cleanup_claims', 'operational', 'Short-lived source-removal interlock; copying preserves the original expiry.'),
    carry('eval_candidates', 'operational', 'Captured retrieval eval candidates.'),
    carry('eval_capture_failures', 'operational', 'Eval capture failure log.'),
    carry('eval_contradictions_cache', 'operational', 'Paid contradiction judge cache; rebuilding spends money.'),
    carry('eval_contradictions_runs', 'operational', 'Contradiction eval run history.'),
    carry('eval_takes_quality_runs', 'operational', 'Takes quality eval run history.'),
    carry('extract_atoms_page_state', 'user_data', 'Atom extraction ledger per page.'),
    carry('extract_atoms_transcript_state', 'user_data', 'Atom extraction ledger per transcript file.'),
    carry('extract_rollup_7d', 'operational', 'Seven-day extraction rollup counters.'),
    carry('fact_purges', 'user_data', 'Text-free fact purge tombstones (#5575); dropping them would let purged claims re-import.'),
    carry('fact_relink_attempts', 'operational', 'Fact relink attempt log.'),
    carry('fact_withdrawals', 'user_data', 'Fact withdrawal ledger (forget); must never be lost.'),
    carry('facts', 'user_data', 'Facts with attribution columns and the superseded_by self-FK.'),
    carry('files', 'user_data', 'File metadata; object bytes stay in the storage backend.'),
    carry('git_canonical_brain', 'operational', 'Git-canonical fence counter (GBRA-95 G7a): sources whose config sets canonical = git, kept by triggers on sources that the copy bypasses; the target would otherwise read zero and its writer guard would refuse nothing.'),
    carry('guest_marks', 'security', 'Who each guest note was saved for, from which group and by which writer (GBRA-504); the outside-guest warning is built from it, never from page text.'),
    carry('guest_promotions', 'user_data', 'Guest notes the owner kept as owner pages, and where.'),
    carry('guest_sources', 'security', 'Which sources hold outside-guest notes, their writer list and tier ceiling; dropping it would let any writer add owner-tier pages there.'),
    carry('ingest_applied_captures', 'operational', 'Applied /ingest captures by job idempotency key, so a re-run or a replay of a capture after graduation still writes nothing.'),
    carry('ingest_log', 'operational', 'Ingestion log.'),
    carry('learning_items', 'user_data', 'The learning ledger: what each night recorded and whether the owner was shown, kept, undid or answered it; that history cannot be rebuilt from the targets.'),
    carry('libraries', 'security', 'Attached read-only reference library registry and cross-process access/disconnect epochs; derived local FTS indexes stay rebuildable per Brain Host.'),
    carry('library_grants', 'security', 'Per-principal read grants and revocation records for reference libraries; dropping them would lose access boundaries.'),
    carry('library_session_taint', 'security', 'Session-level reference library taint watermarks enforcing post-revocation archive and history exclusion.'),
    carry('links', 'user_data', 'Page graph links.'),
    carry('link_edge_proposals', 'user_data', 'Relationship contradiction proposals with the user\'s accept/reject/undo decisions and the paid judge results behind them.'),
    carry('link_relationships', 'user_data', 'Temporal relationship state; recorded_at and retired_at keep when the brain first and last saw a relationship, which a rebuild cannot recover.'),
    carry('link_transitions', 'user_data', 'Dated start/end evidence for relationships, including manual add_link dates that exist nowhere else.'),
    carry('loop_suppressions', 'user_data', 'Open-loop mutes the user chose.'),
    carry('mcp_request_log', 'operational', 'MCP request log.'),
    carry('mcp_request_log_rollup', 'operational', 'Per-token tally of request-log rows the retention prune removed; the dashboard\'s lifetime totals and the usage windows\' pruned-before date read it.'),
    carry('mcp_spend_log', 'operational', 'MCP spend log.'),
    carry('mcp_spend_reservations', 'operational', 'Pending and unresolved MCP charges; admission counts them and late settlement needs them.'),
    carry('memory_proposals', 'user_data', 'Held QM proposals awaiting owner review and their closed outcomes until retention; replays and receipts read them.'),
    carry('mention_gazetteer_entries', 'operational', 'Entity mention index: the linkable names the last mention pass used per source; a name change rescans only affected pages.'),
    carry('mention_index_status', 'operational', 'Entity mention index: per-source pass state, generation and coverage the entity card reports.'),
    carry('migration_impact_log', 'operational', 'Remediation impact log.'),
    carry('minion_attachments', 'operational', 'Job attachments.'),
    carry('minion_budget_log', 'operational', 'Job budget events.'),
    carry('minion_inbox', 'operational', 'Job inbox messages.'),
    carry('minion_jobs', 'operational', 'Job queue; orphaned leases reset under the kernel lock so the target worker runs each job once.', {
      transforms: [
        { column: 'status', rule: "active -> waiting", expression: `CASE WHEN ${ACTIVE_JOB} THEN 'waiting' ELSE status END` },
        { column: 'lock_token', rule: 'cleared on active jobs', expression: `CASE WHEN ${ACTIVE_JOB} THEN NULL ELSE lock_token END` },
        { column: 'lock_until', rule: 'cleared on active jobs', expression: `CASE WHEN ${ACTIVE_JOB} THEN NULL ELSE lock_until END` },
        { column: 'timeout_at', rule: 'cleared on active jobs', expression: `CASE WHEN ${ACTIVE_JOB} THEN NULL ELSE timeout_at END` },
        { column: 'started_at', rule: 'cleared on active jobs', expression: `CASE WHEN ${ACTIVE_JOB} THEN NULL ELSE started_at END` },
      ],
    }),
    carry('minion_lease_pressure_log', 'operational', 'Lease pressure log.'),
    carry('minion_self_fix_log', 'operational', 'Self-fix log.'),
    carry('model_batch_attempts', 'operational', 'Batch membership (#9820): which custom id of which batch carried which item, with its hold and settled cost; dropping it would leave sent batches unmatched and their holds unsettled.'),
    carry('model_batch_items', 'user_data', 'Batch route items (#9820): each page or transcript request with its state and, until applied, its stored model answer; dropping them would resend paid requests or lose answers already paid for.'),
    carry('model_batch_source_grants', 'user_data', 'The owner\'s consent for a private source to batch (#9820), bound to the source incarnation; dropping it only withholds batching, carrying it keeps the owner\'s choice.'),
    carry('model_batches', 'operational', 'Batches sent to Anthropic (#9820) with provider id, state and money held and settled; dropping them would orphan open batches at the provider and their holds.'),
    carry('needs_rederive', 'user_data', 'Derived rows hidden by purge pending re-derivation (#5575); dropping them would resurface purged-derived content.'),
    carry('oauth_clients', 'security', 'OAuth clients and their grants; client secrets stay valid.'),
    carry('oauth_grant_audit', 'security', 'OAuth grant change audit trail.'),
    carry('oauth_refresh_rotations', 'security', 'Rotated refresh token hashes per sign-in family; dropping them loses reuse detection and the short reuse grace (#9364).'),
    carry('oauth_tokens', 'security', 'Issued OAuth access and refresh token hashes.'),
    carry('op_checkpoint_paths', 'operational', 'Resumable operation checkpoints.'),
    carry('op_checkpoints', 'operational', 'Resumable operation checkpoints.'),
    carry('open_loops', 'user_data', 'Open loops and their status.'),
    carry('owner_only_marks', 'security', 'Rows derived from a removed owner-only origin (GST-3032); dropping them would reopen those rows to other members.'),
    carry('page_aliases', 'user_data', 'Page aliases.'),
    carry('page_body_manifest', 'user_data', 'Segmented page bodies: which segment texts make each body generation, in order; without it a large page has no body.'),
    carry('page_body_staging_parts', 'operational', 'Raw parts of open upload sessions; without them a client resuming an upload starts over.'),
    carry('page_body_stagings', 'operational', 'Body stagings of segmented writes and upload sessions (idempotent begin and commit, expiry deadlines).'),
    carry('page_body_staging_texts', 'operational', 'The segment texts each live body staging needs, so a page purge keeps an unpublished write\'s texts.'),
    carry('page_derivation_spend', 'operational', 'Large-page derivation spend ledger: per-page lifetime spend of fact and synopsis extraction under derive.max_usd_per_page; without it a page could be paid for past its cap.'),
    carry('page_embedding_budget', 'operational', 'Large-page embedding spend ledger: per-page spend, holds awaiting approval and caps; without it held pages would embed without consent.'),
    carry('page_extraction_state', 'operational', 'Extraction watermarks, durable derived-state coverage receipts, failure budgets, authority snapshots, and partial-input receipts per page and pipeline; without them derived catch-up loses coverage and retry ceilings. Process-owned leases clear on graduation while keeping Cut C dispatch keys and provider batch refs.', {
      transforms: [
        { column: 'in_flight_owner', rule: 'cleared', expression: 'NULL' },
        { column: 'in_flight_lease_expires_at', rule: 'cleared', expression: 'NULL' },
        { column: 'in_flight_attempt_id', rule: 'cleared', expression: 'NULL' },
      ],
    }),
    carry('page_facts_reconcile', 'operational', 'Facts reconcile watermark: per-page revision extract_facts last reconciled; without it every page is due again.'),
    carry('page_generation_clock', 'operational', 'Page generation clock (derived side table, verified equal).'),
    carry('page_label_guards', 'security', 'The tier the owner\'s label repairs set on a page (GST-2521); dropping it would let an agent write at the page\'s own tier widen the labels the owner set.'),
    carry('page_mention_state', 'operational', 'Entity mention index: per-page mention watermark; without it every page is due for a rescan.'),
    carry('page_projection_jobs', 'operational', 'Pending page projection work (derived side table, verified equal).'),
    carry('page_purges', 'user_data', 'Text-free page purge tombstones (#5575); dropping them would let purged pages re-import.'),
    carry('page_retrievals', 'operational', 'Retrieval telemetry: when a user-facing read last surfaced each page (stale-page bias, volunteer usage stats).'),
    carry('page_segment_derivations', 'operational', 'Per-segment derivation watermarks (links, mentions, timeline, fences, conversation facts, backstop, synopsis) keyed by manifest occurrence; without them the next pass re-derives every segment, including paid conversation-facts windows.'),
    carry('page_segment_derivation_purge_pages', 'operational', 'Pages whose derivation rows entered a recorded purge sweep\'s scope while it ran (an occurrence retired, a page soft-deleted); without them a graduated brain finishes a sweep without checking those pages again.'),
    carry('page_segment_derivation_purges', 'operational', 'Recorded purge sweeps of segment derivation rows still in progress, with their cursor and claim; without them a graduated brain stops refusing claimed text and never finishes sweeping it out of copied derivation rows.'),
    carry('page_segment_texts', 'user_data', 'Segment texts of segmented page bodies, stored once per source; without them a large page has no body.'),
    carry('page_versions', 'user_data', 'Page revision history with attribution.'),
    carry('page_write_guards', 'operational', 'Lock anchors a page write inserts and then locks (INSERT ... ON CONFLICT DO NOTHING, SELECT ... FOR UPDATE), per source incarnation and slug; they hold no data, so a lost row is made again by the next write. The Rust shadow seed does not copy them (a lock anchor, rust/docs/store/seed.md): the Rust store holds the same lock on the page key.'),
    carry('pages', 'user_data', 'Pages with ids, knowledge_revision, revision attribution and timestamps.'),
    carry('people_candidate_labels', 'operational', 'Optional model labels for people candidates (paid); without them the cycle labels every candidate again.'),
    carry('people_promotion_receipts', 'user_data', 'Receipts of the owner\'s people promotes: what each moved and created, so undo can reverse it exactly.'),
    carry('persistence_counters', 'operational', 'Request admission counters; carried and recomputable from the carried requests.'),
    carry('persistence_effects', 'operational', 'Postcommit outbox; orphaned claims reset so the target worker can claim them, delayed effects keep next_attempt_at.', {
      transforms: [
        { column: 'state', rule: 'running -> queued', expression: "CASE WHEN state = 'running' THEN 'queued' ELSE state END" },
        { column: 'execution_token', rule: 'cleared on queued, running and failed effects', expression: `CASE WHEN ${ORPHAN_EFFECT} THEN NULL ELSE execution_token END` },
        { column: 'claim_expires_at', rule: 'cleared on queued, running and failed effects', expression: `CASE WHEN ${ORPHAN_EFFECT} THEN NULL ELSE claim_expires_at END` },
      ],
    }),
    carry('persistence_local_writers', 'security', 'Local writer credentials (cli/stdio) and revocations.'),
    carry('persistence_requests', 'user_data', 'Write requests: idempotency records and outcomes, so replays return the stored outcome; client_request_id keeps the client\'s original id beside its UUIDv5.'),
    carry('persistence_source_bindings', 'user_data', 'Source to worktree bindings.'),
    carry('persistence_topology_changes', 'user_data', 'Topology change journal.'),
    carry('persistence_worktree_refreshes', 'user_data', 'Worktree refresh journal.'),
    carry('persistence_worktrees', 'user_data', 'Managed worktrees; heartbeats reset.', {
      transforms: [{ column: 'heartbeat_at', rule: 'cleared', expression: 'NULL' }],
    }),
    carry('persistence_writer_protocols', 'operational', 'Writer protocol registrations per worktree owner.'),
    carry('pinned_questions', 'user_data', 'Pinned questions with their consent state, answers (paid work) and spend; a refresh lease held mid-graduation is cleared so the target can refresh.', {
      transforms: [
        { column: 'lease_token', rule: 'cleared', expression: 'NULL' },
        { column: 'lease_owner', rule: 'cleared', expression: 'NULL' },
        { column: 'lease_expires_at', rule: 'cleared', expression: 'NULL' },
      ],
    }),
    carry('question_evidence', 'user_data', 'Per-sentence evidence pointers of pinned answers; without them every answer reads stale.'),
    carry('raw_data', 'user_data', 'Raw source payloads per page.'),
    carry('reason_purge_tombstones', 'user_data', 'Text-free (commit, path) pairs a purge found a change reason in; dropping them would let a later sync bring the purged reason back.'),
    carry('retrieval_event_links', 'operational', 'Typed edges each recorded answer used; keeps recent answers rateable.'),
    carry('retrieval_event_pages', 'operational', 'Pages and revisions each recorded answer used; keeps recent answers rateable.'),
    carry('retrieval_events', 'operational', 'Recorded answers (answer_id, client, op) within the retention window.'),
    carry('retrieval_feedback', 'user_data', 'Ratings and citation signals with the weight change each applied.'),
    carry('retrieval_weights', 'user_data', 'Learned retrieval feedback weights per page and edge.'),
    carry('search_telemetry', 'operational', 'Search telemetry rollups.'),
    carry('secret_store', 'user_data', 'Encrypted originals of redacted secrets; without them a marker can never be revealed or restored.'),
    carry('secret_store_occurrence', 'user_data', 'Where each secret store entry was redacted; restore splices the original back at these places.'),
    carry('session_context_state', 'operational', 'Ambient recall session state.'),
    carry('shared_skill_delivery_batches', 'operational', 'Shared-skill delivery batches and acknowledgments.'),
    carry('shared_skill_heads', 'user_data', 'Shared-skill heads.'),
    carry('shared_skill_members', 'user_data', 'Shared-skill installations.'),
    carry('shared_skill_packs', 'user_data', 'Shared-skill packs.'),
    carry('shared_skill_policies', 'user_data', 'Shared-skill policies.'),
    carry('shared_skill_policy_audit', 'user_data', 'Shared-skill policy audit trail.'),
    carry('shared_skill_revision_leases', 'user_data', 'User pins and delivery retention promises with their expiries (not process leases).'),
    carry('shared_skill_revisions', 'user_data', 'Shared-skill revisions; stored_bytes is generated and never inserted.'),
    carry('shared_skill_state', 'security', 'Shared-skill serving epoch and delivery token secret.'),
    carry('slug_aliases', 'user_data', 'Slug aliases.'),
    carry('slug_rename_history', 'security', 'Every slug a page has had, which the folder-rule lineage test follows; dropping it would judge derivatives by whatever page took an old slug.'),
    carry('source_ingestion_receipts', 'user_data', 'Source ingestion receipts.'),
    carry('sources', 'user_data', 'Sources with incarnations and archive state.'),
    carry('subagent_messages', 'operational', 'Subagent job transcripts.'),
    carry('subagent_tool_executions', 'operational', 'Subagent tool execution log.'),
    carry('sync_wanted_markers', 'operational', 'Pending sync requests (GBRA-133): a sync trigger, push or nudge not yet drained; dropping them would lose an accepted request. Rows name carried sources and jobs; the target\'s residents drain them.'),
    carry('synthesis_evidence', 'user_data', 'Synthesis citations.'),
    carry('tags', 'user_data', 'Page tags.'),
    carry('take_domain_assignments', 'user_data', 'Take domain assignments.'),
    carry('take_horizons', 'user_data', 'Forecast horizons per take, owner-set or from the stated-horizon scan.'),
    carry('take_grade_cache', 'operational', 'Paid take grading cache; rebuilding spends money.'),
    carry('take_nudge_log', 'operational', 'Take nudge log.'),
    carry('take_proposals', 'user_data', 'Take proposals and their status.'),
    carry('take_purges', 'user_data', 'Text-free take purge tombstones (#5575); dropping them would let purged takes re-project.'),
    carry('takes', 'user_data', 'Takes with attribution and supersession.'),
    carry('task_corrections', 'user_data', 'Ordered owner correction ledger entries per continuity task; monotonic seq values are required for Cut C approval CAS.'),
    carry('tasks', 'user_data', 'Cross-harness continuity task state, active harness lease epoch, correction seq, and bound rule revision digest.'),
    carry('think_ab_results', 'operational', 'Think A/B eval results.'),
    carry('timeline_entries', 'user_data', 'Timeline entries with attribution.'),
    carry('trust_proposals', 'user_data', 'Pending and decided trust decisions (#5575); dropping them would lose owner review state.'),
    carry('trust_allow_rules', 'user_data', 'The owner\'s receipted write-gate allow rules (gbrain trust allow); dropping them would re-quarantine sources the owner allowed.'),
    carry('wake_cron_runs', 'operational', 'Cron runs gbrain wakeshift emit recorded (Wakeshift); an open cron watch reconciles against them, so a run reported just before the move still wakes its watcher.'),
    carry('wake_crons', 'operational', 'The cron names the owner registered for watch_cron (Wakeshift); dropping them would make every cron watch read not_found.'),
    carry('wake_forgets', 'operational', 'Queued Wakeshift forget-user calls for removed members and revoked credentials; dropping them would skip a deletion the operator owes (Wakeshift ToS 8.2).'),
    carry('wake_subscriptions', 'operational', 'Report-back watches (Wakeshift): open ones point at jobs minion_jobs carries and at Wakeshift subscriptions that outlive the move, so a wake still arrives after graduation.'),
    carry('wake_terms_acceptances', 'operational', 'Members\' acceptances of the operator\'s Wakeshift terms; dropping them would ask every member to agree again.'),
    carry('wanted_links', 'user_data', 'Unresolved authored links (wanted pages); the edge appears when the target page is written, so they are not re-derived without a full re-extraction.'),
    carry('work_claims', 'user_data', 'Who holds each piece of work and until when; dropping them would let a second worker take live work.'),
    carry('work_events', 'user_data', 'The append-only history of every piece of work, with the keys that stop a repeated call from acting twice.'),
    carry('work_evidence', 'user_data', 'Proof attached to work; without it finished work could not be verified and closed.'),
    carry('work_holds', 'user_data', 'Holds that block work until its owner decides; dropping them would release held work.'),
    carry('work_inbox_cursors', 'user_data', 'How far each piece of work has handled its messages; without it handled messages would look new.'),
    carry('work_objectives', 'user_data', 'The work itself: state, revision, owner, deadlines and prerequisites.'),
    carry('work_outbox', 'operational', 'Notifications written with the state they announce and not yet delivered.'),
    carry('work_principals', 'security', 'Hashed work tokens with their role, project and scopes; tokens keep authorizing on the target.'),
    carry('work_routes', 'operational', 'Which project and captain each repository sends new work to.'),
    carry('work_watches', 'user_data', 'Timers and outside subscriptions tied to work, with their superseded and cancelled state.'),
    carry('write_gate_hold_rechecks', 'operational', 'Held writes a purge kept for another page, waiting for the maintenance sweep to check them again; dropping them would leave a held write two side-by-side purges left behind in the database.'),
    carry('write_gate_holds', 'user_data', 'Facts and takes the write gate held for the owner\'s review (#5575); dropping them would lose content awaiting release or drop.'),
    carry('write_gate_receipts', 'user_data', 'Write-gate verdicts (flag/quarantine) per persisted row (#5575); dropping them would forget which agent-written instructions are unconfirmed.'),

    entry('persistence_brain', 'rebind', 'user_data', 'Brain identity and flags carry (brain_id keeps every identity file valid); enabled is set on the target only at cutover.', {
      transforms: [{ column: 'enabled', rule: 'false until cutover', expression: 'false' }],
    }),
    entry('persistence_host_bindings', 'rebind', 'user_data', 'Host bindings carry only when host_id is this host and local_path passes the physical-root check.'),

    entry('query_cache', 'rebuild', 'operational', 'Query result cache; regenerated on the target.'),
    entry('code_traversal_cache', 'rebuild', 'operational', 'Code traversal cache; regenerated on the target.'),
    entry('page_view_digests', 'rebuild', 'operational', 'get_page view sizes and sha256 of segmented pages per revision; recomputed by the next read on the target.'),
    entry('chunk_fts', 'rebuild', 'operational', 'Postgres-only skinny FTS projection rebuilt online on the target after copy.', { engines: { pglite: false, postgres: true, rust: false } }),

    entry('planner_stats_deltas', 'discard', 'operational', 'PGLite-only planner accounting.', { engines: { pglite: true, postgres: false, rust: false } }),
    entry('planner_stats_state', 'discard', 'operational', 'PGLite-only planner accounting.', { engines: { pglite: true, postgres: false, rust: false } }),
    entry('gbrain_cycle_locks', 'discard', 'operational', 'TTL run locks; every row is an orphan under the kernel lock.'),
    entry('budget_reservations', 'discard', 'operational', 'Daily-ledger holds (src/core/budget/daily-ledger.ts) that expire within minutes; budget_ledger carries the day\'s totals, so a hold dropped mid-graduation stays counted as reserved until its UTC day ends (only tightening that day\'s cap).'),
    entry('subagent_rate_leases', 'discard', 'operational', 'Job-owned concurrency leases that expire.'),
    entry('engine_writer_coverage_gaps', 'discard', 'operational', 'Swap eligibility gap rows (shadow mode only): when the source brain could not record a writer; the target starts its own window.'),
    entry('engine_writer_observations', 'discard', 'operational', 'Swap eligibility writer observations (shadow mode only): which processes wrote the source brain; the target starts its own window.'),
    entry('engine_writer_sessions', 'discard', 'operational', 'Swap eligibility writing connections (shadow mode only, recorded by the writer hooks on the source brain); the target starts its own window.'),
    entry('persistence_consumers', 'discard', 'operational', 'Per-process consumer heartbeat rows (#6317): each is renewed every 10 s by a live process on the source host and lapses in 90 s; the target\'s consumers write their own rows.'),
    entry('sync_notifier_leases', 'discard', 'operational', 'Host notifier lease (GBRA-133): renewed every heartbeat by a live resident on the source engine and lapses in two; the target\'s residents claim their own.'),
    entry('sync_notifier_sources', 'discard', 'operational', 'Per-source notifier runtime state and coverage (GBRA-133), written by the source engine\'s resident; the target\'s resident re-observes HEAD, and a classic source\'s syncer host is recorded again by its next sync on the target (until then it reads not monitored).'),
    entry('oauth_codes', 'discard', 'security', 'One-time authorization codes; an in-flight OAuth handshake restarts.'),

    entry('page_links', 'schema_owned', 'operational', 'View over links; each engine\'s schema defines it.', { kind: 'view' }),
    entry('file_migration_ledger', 'schema_owned', 'operational', 'Postgres-only file storage migration ledger written by the target initSchema.', { engines: { pglite: false, postgres: true, rust: false } }),
    entry('trust_policy_state', 'schema_owned', 'operational', 'Each engine\'s own trust policy generation counter (#5575 ENG-11), seeded by its migration; caches compare it per engine, so it is never copied or compared.'),
    entry('persistence_graduation', 'schema_owned', 'operational', 'Each engine\'s own graduation custody row (source: quiesced/cutover; target: copying..authoritative); never copied, digested or compared.'),
  ],
};

export function expectedRelations(engine: EngineKind, inv: Inventory = GRADUATION_INVENTORY): readonly string[] {
  return inv.entries.filter(e => e.engines[engine]).map(e => e.relation).sort();
}

/** Tables, partitioned tables, views, materialized views and foreign tables in the current schema. */
export async function listRelations(engine: BrainEngine): Promise<readonly { relation: string; kind: 'table' | 'view' }[]> {
  const rows = await engine.executeRaw<{ relname: string; relkind: string }>(`SELECT c.relname, c.relkind::text AS relkind FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition
    ORDER BY c.relname COLLATE "C"`);
  return rows.map(r => ({ relation: r.relname, kind: r.relkind === 'v' || r.relkind === 'm' ? 'view' : 'table' }));
}

async function schemaVersion(engine: BrainEngine): Promise<number | null> {
  try {
    const [row] = await engine.executeRaw<{ value: string }>("SELECT value FROM config WHERE key='version'");
    return row ? Number(row.value) : null;
  } catch { return null; }
}

/** Throws graduation_unclassified_table when the live relation set differs from the inventory for this engine. */
export async function assertRelationSet(engine: BrainEngine, kind: EngineKind, inv: Inventory = GRADUATION_INVENTORY): Promise<void> {
  const live = await listRelations(engine);
  const expected = new Map(inv.entries.filter(e => e.engines[kind]).map(e => [e.relation, e]));
  const liveNames = new Set(live.map(r => r.relation));
  const unclassified = live.filter(r => !expected.has(r.relation)).map(r => r.relation);
  const missing = [...expected.keys()].filter(name => !liveNames.has(name)).sort();
  const wrongKind = live.filter(r => expected.has(r.relation) && expected.get(r.relation)!.kind !== r.kind).map(r => r.relation);
  if (!unclassified.length && !missing.length && !wrongKind.length) return;
  const version = await schemaVersion(engine);
  const newer = version !== null && version > LATEST_VERSION;
  const parts = [
    unclassified.length ? `unclassified: ${unclassified.join(', ')}` : '',
    missing.length ? `missing: ${missing.join(', ')}` : '',
    wrongKind.length ? `wrong kind: ${wrongKind.join(', ')}` : '',
  ].filter(Boolean).join('; ');
  const verify = { argv: ['gbrain', 'migrate', '--to', 'postgres', '--plan', '--url-env', 'GBRAIN_TARGET_URL', '--json'] };
  throw opError('graduation_unclassified_table',
    `The ${kind} schema does not match this gbrain's graduation inventory (${parts}).`,
    newer
      ? `The ${kind} brain is at schema v${version}, newer than this gbrain (v${LATEST_VERSION}). Ask the user to upgrade gbrain on this machine (gbrain upgrade), then plan the move again. --force never bypasses this.`
      : 'A relation this gbrain\'s own migrations create has no graduation inventory row, so nothing was copied. Report this as a gbrain bug with the relation names; --force never bypasses this.',
    {
      why: newer
        ? 'Graduation copies only relations it knows how to classify; a newer schema may hold state this binary would silently drop.'
        : 'Every relation must be classified carry, rebind, rebuild, discard or schema-owned before a copy, so no state is lost by omission.',
      fix: newer
        ? { argv: ['gbrain', 'upgrade'], consent: [], actor: 'user', why: 'A newer gbrain knows the newer schema\'s relations.', requires_exclusive: false,
          user_message: 'This brain was written by a newer gbrain. Please run `gbrain upgrade` on this machine, then I can plan the move again.', verify }
        : { consent: [], actor: 'agent', why: 'An inventory row is missing in this gbrain release; a maintainer must add it.', requires_exclusive: false, verify },
      reason: newer ? 'newer_schema' : 'missing_inventory_row',
    });
}

interface ForeignKey { name: string; child: string; parent: string; childColumns: string[]; parentColumns: string[] }

/** Every FK constraint in the current schema, read from pg_constraint. */
export async function foreignKeys(engine: BrainEngine): Promise<readonly ForeignKey[]> {
  const rows = await engine.executeRaw<{ name: string; child: string; parent: string; child_cols: string; parent_cols: string }>(`SELECT c.conname AS name,
      ch.relname AS child, pa.relname AS parent,
      (SELECT json_agg(a.attname ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY k(n,ord) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n)::text AS child_cols,
      (SELECT json_agg(a.attname ORDER BY k.ord) FROM unnest(c.confkey) WITH ORDINALITY k(n,ord) JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n)::text AS parent_cols
    FROM pg_constraint c JOIN pg_class ch ON ch.oid=c.conrelid JOIN pg_class pa ON pa.oid=c.confrelid
    JOIN pg_namespace n ON n.oid=c.connamespace
    WHERE c.contype='f' AND n.nspname=current_schema()
    ORDER BY ch.relname COLLATE "C", c.conname COLLATE "C"`);
  return rows.map(r => ({ name: r.name, child: r.child, parent: r.parent, childColumns: JSON.parse(r.child_cols), parentColumns: JSON.parse(r.parent_cols) }));
}

/** Kahn's algorithm over parent -> child edges (self-FKs ignored), ties broken by name; throws on a cycle. */
export function topologicalOrder(nodes: readonly string[], edges: readonly { parent: string; child: string }[]): string[] {
  const set = new Set(nodes);
  const indegree = new Map(nodes.map(n => [n, 0]));
  const children = new Map<string, Set<string>>(nodes.map(n => [n, new Set()]));
  for (const { parent, child } of edges) {
    if (parent === child || !set.has(parent) || !set.has(child) || children.get(parent)!.has(child)) continue;
    children.get(parent)!.add(child);
    indegree.set(child, indegree.get(child)! + 1);
  }
  const ready = nodes.filter(n => indegree.get(n) === 0).sort();
  const order: string[] = [];
  while (ready.length) {
    const next = ready.shift()!;
    order.push(next);
    for (const child of children.get(next)!) {
      indegree.set(child, indegree.get(child)! - 1);
      if (indegree.get(child) === 0) { ready.push(child); ready.sort(); }
    }
  }
  if (order.length !== nodes.length) {
    const cyclic = nodes.filter(n => !order.includes(n)).sort();
    throw new Error(`Foreign-key cycle among ${cyclic.join(', ')}: graduation needs an acyclic FK graph apart from self-references.`);
  }
  return order;
}

/** Carry and rebind entries present on this engine, parents before children. */
export async function copyOrder(engine: BrainEngine, inv: Inventory = GRADUATION_INVENTORY): Promise<readonly InventoryEntry[]> {
  const live = new Set((await listRelations(engine)).map(r => r.relation));
  const copied = inv.entries.filter(e => (e.class === 'carry' || e.class === 'rebind') && live.has(e.relation));
  const byName = new Map(copied.map(e => [e.relation, e]));
  return topologicalOrder([...byName.keys()], await foreignKeys(engine)).map(name => byName.get(name)!);
}

/** The relation and every table that references it transitively, in topological order (the re-copy closure). */
export async function fkClosure(engine: BrainEngine, relation: string): Promise<readonly string[]> {
  const fks = await foreignKeys(engine);
  const closure = new Set([relation]);
  for (let grew = true; grew;) {
    grew = false;
    for (const fk of fks) if (closure.has(fk.parent) && !closure.has(fk.child)) { closure.add(fk.child); grew = true; }
  }
  return topologicalOrder([...closure], fks);
}
