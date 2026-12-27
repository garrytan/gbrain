/**
 * Runtime knobs read directly with `engine.getConfig()` (#6780), registered
 * so `gbrain config set` accepts them without --force. Spread into
 * KNOWN_CONFIG_KEYS (config.ts); test/config-reader-keys-registered.test.ts
 * fails when a src/ reader names a key that is neither registered nor
 * recorded as internal state.
 */
import { PROPOSE_SIGNALS } from './onboard/propose-signals.ts';

export const RUNTIME_READER_CONFIG_KEYS: readonly string[] = [
  'loops.owner_addresses', // google/loops-owner-addresses.ts (#10094): the owner's other mailboxes, a comma list; Gmail loop detection counts mail from them as the owner's own, default none
  'apple.helper.port', // imessage/imessage-source.ts: the GBrain Helper's loopback port an imessage source reads (set by setup; no default)
  'dedupe.exa', 'dedupe.exa_run_cap', 'dedupe.exa_total_cap_usd', // entities/evidence/exa.ts (GST-3609): web search for gbrain dedupe classes/sample --exa, off unless on and EXA_API_KEY is set; queries per run, default 2000; total spend cap in USD, default 25
  'google.gmail.redact_credentials', // google/gmail-redact.ts (#9389): true = each Gmail sweep replaces labelled one-time codes, sign-in links, credentials and labelled passwords in message bodies with placeholders before they are stored, default false
  'google_contacts.identity_links', // google/contact-identity.ts (GST-3609): on = each Google sync links the contacts it changed by exact email or phone; off / --unlink disables, default on
  'identity.phone_country_code', // phone-key.ts, read by ops/whois.ts and apple-contacts/apple-contacts-source.ts: country code for phone numbers written without one, default 1
  'apple_contacts.write', 'apple_contacts.destructive_writes', 'apple_contacts.owner_key_file', // commands/apple-contacts.ts (GST-3278): write switch off|dry_run|on and destructive switch, both default off; absolute path of the 0600 owner key file
  'apple_contacts.enrich', 'apple_contacts.write_token_file', 'apple_contacts.enrich.create_cards', // apple-contacts/enrich.ts (GST-3278 PR 2): enrichment after each pull off|dry_run|on, default off; absolute path of the 0600 write:contacts:enrich token file; new cards from Google Contacts, default false
  'embed.max_usd_per_page', // page-embedding-budget.ts: large-page embedding cap, default $2 (unlimited under spend.posture tokenmax)
  'derive.max_usd_per_page', // page-spend.ts: large-page cap per paid derivation (facts, synopsis), default $2 (unlimited under spend.posture tokenmax)
  'embed.content_drift.pass_interval_hours', // content-drift-sweep.ts: hours between completed content-drift passes, default 24 (0 = every run)
  'facts.absorb_warn_threshold', // doctor facts_extraction_health absorb-refusal warn threshold, default 10 per 24 h
  'facts.agent_noise_scrubber', 'facts.extract_cron_jobs', // facts/noise-scrubber-config.ts (GST-5464): dual-plane 4-layer agent noise scrubber mode (on|off|shadow, default on) and cron archive extraction policy (none|all|<slug,...>, default none)
  'facts.dedup_veto', // facts/idf-veto.ts (sb2-02, GST-5459): near-duplicate discriminator guard on|shadow|off, default on
  'think.trajectory_enabled', // think/index.ts: trajectory substrate on temporal intents, default on
  'think.remote_models', // ops/takes.ts (GBRA-437): comma-separated models a remote think may pick; default empty, so remote callers get the host think model
  'cycle.propose_takes.budget_usd', 'cycle.grade_takes.budget_usd', 'cycle.calibration_profile.budget_usd', // cycle/base-phase.ts: per-run USD caps of the calibration phases, 0 spends nothing (GST-3490)
  'maintenance.embed', 'cycle.grade_takes.enabled', 'cycle.calibration_profile.enabled', 'cycle.standing_questions.refresh', 'cycle.extract_atoms.enabled', 'cycle.synthesize_concepts.enabled', 'dream.triage.enabled', // paid-step-switch.ts, cycle/pack-phase-gate.ts: off switches of paid steps, default on (the last two also need a pack that declares the phase)
  'cycle.grade_takes.auto_resolve.enabled', // cycle/grade-takes.ts: apply verdicts at or above the 0.95 confidence threshold, default off (#7542)
  'embedding_image_ocr_max_images', 'embedding_image_ocr_max_usd', // import-file.ts image-OCR per-run caps, default 200 images / $1
  'agent.search_snippet_chars', // ops/search.ts subagent snippet cap, default 300 (0 = full text)
  'skillopt.allowed_skills', // JSON array of skills remote callers may optimize (ops/skillopt.ts, shared-skills/optimizer.ts); default deny-all
  'skillopt.capture_enabled', // skillopt/held-out.ts production rollout capture, default off
  'entity_identity.union', // entity-identity.ts: links/backlinks union across identity co-members, default off
  'writer.lint_on_put_page', // output/post-write.ts lint after put_page, default off
  'context.hot_memory.session_only', // facts/meta-hook.ts, read by the turn_context and context_pack IPC handlers: hot memory never falls back to other sessions' facts, default off
  'context.hot_memory.ranking', // facts/reinforcement.ts (GST-5461, GST-5786): hot-memory ranking mode recency_head (default) | recent | reinforced
  'context.prompt_cache_mode', // context/turn-tail.ts (GST-5467, GST-6257): OpenClaw prompt-cache mode tail_ephemeral (default) | legacy (file plane)
  'memory_moment.bounded_response', 'memory_moment.pre_action_check', 'memory_moment.select_or_silent', 'memory_moment.rule_resolution', 'memory_moment.correction_mode', // memory-moment/contract.ts, correction-mode.ts & facts/rule-resolution.ts: off-by-default switches for bounded-memory-v1 response, pre-action check hook, select-or-silent gate, scoped rule resolution, and single correction_mode enum (off|shadow|draft_only)
  'search.use_chunk_fts', 'search.chunk_fts_candidate_cap', // search/chunk-fts-config.ts (OREGON-281393 PR D1, GST-7032): Postgres chunk_fts projection routing switch (on|off, default on) and opt-in btree_gin candidate cap (50000..500000, default 50000)
  'serve.cli_socket', // config.ts loadConfigWithEngine (snapshot only) → serve.ts: a Postgres serve answers CLI reads over a private Unix socket, default off
  'sources.refresh_fetch_timeout_ms', 'sources.refresh_drain_wait_ms', // persistence/worktree-refresh.ts: refresh fetch bound (default 120 s) and drain wait (default 60 s), in ms
  'sources.refresh_publish_diverged', // persistence/worktree-refresh.ts (#7686): refresh publishes a diverged checkout's local commits merged with the upstream before fast-forwarding; unset = on when Git durability is on
  'serve.vector_prewarm', // config.ts loadConfigWithEngine (snapshot only) → serve.ts: a Postgres serve prewarms the HNSW indexes into shared_buffers at start when they fit, default off
  'mcp.paid_calls_off', // paid-calls-off.ts: MCP client or token ids (comma-separated, or all) whose calls make no paid model call
  'mcp.stdio_member', // access/caller.ts (GBRA-218): binds a local stdio MCP server to one member; unbound, stdio reads no page that names readers
  'persistence.adopt_quiet_ms', // persistence/local-edit-adoption.ts (GST-1601): how long a local edit must be quiet before it is adopted, default 5000
  'persistence.fast_import_ahead', 'persistence.uncommitted_precheck', 'persistence.three_way_head_fence', 'persistence.drift_classifier_shadow', // persistence/switches.ts (GST-5715): off-by-default switches for inline fast-import, uncommitted precheck/probe, three-way HEAD fence, and shadow drift classifier
  'persistence.uncommitted_edit_probe_ms', 'persistence.uncommitted_edit_max_age_ms', // persistence/dirty-horizon.ts (GST-5715): bounded probe window (default 2500 ms) and durable dirty-file horizon (default 120000 ms)
  'access.owner_member', // access/owner.ts (GST-2059): the member who owns this brain; credentials bound to it read private pages (gbrain access owner set)
  'access.owner_reads_restricted', // access/owner.ts (GST-2490): '1' lets owner-bound credentials read past readers lists and rules (gbrain access owner reads-restricted on)
  'access.members_read_lineage', // access/lineage.ts (GBRA-108 design 3): '1' lets a member read derived pages and facts of origins it reads (gbrain access members-read-lineage on)
  'access.serves', // access/serves.ts (GST-363): one or several; explicit wins over the enabled-member count (gbrain setup --serves several writes it)
  'access.enforced_member_writes', // cli/enforced-member.ts (GST-2675): refuse makes GBRAIN_ENFORCED_MEMBER refuse every member write; unset or checked = writes checked as today; any other value or a failed read refuses
  'access.requester_scope_enforce', // access/requester-scope.ts (GST-363): false turns the unscoped-read refusal on a brain that serves several people into a notice (hosted, until connections are bound); default on
  'mcp.stdio_may_act_for', // access/audience.ts (GBRA-231): whom a local stdio server may act for (_meta.on_behalf_of); unset, stdio refuses every audience
  'proposals.ttl_hours', 'proposals.max_pending_per_actor', 'proposals.max_pending_per_credential', // persistence/memory-proposals.ts: held QM proposal TTL (168 h) and pending caps (10 per person, 50 per credential)
  'transcripts.archive.enabled', 'transcripts.archive.source', 'transcripts.archive.timezone', // transcripts/archive.ts (GST-2768): the conversation archive switch (gbrain transcripts archive on|off), its source (default conversations) and the timezone its days are cut in (pinned per source on the first run)
  'transcripts.archive.backfill_days_per_run', 'transcripts.archive.run_window_days', 'transcripts.archive.quiet_minutes', 'transcripts.archive.max_bytes', // transcripts/archive.ts: days one backfill run writes, days a run re-reads, minutes of quiet before an open day embeds, and SQLite store byte cap override (up to 16gb; JSONL stays bounded at 50mb)
  'transcripts.archive.maintenance_floor_min', 'transcripts.archive.stale_days', // transcripts/archive-maintenance.ts (GST-2768 PR 3): minutes between maintenance-pass archive runs (360) and days behind before doctor transcript_archive_freshness warns (2)
  'transcripts.codex.include_guardian', // transcripts/codex.ts (#12830): opt in to importing/archiving Codex guardian_review approval rollouts (default false)
  'episodes.personal_default.enabled', 'episodes.personal_default.source', 'episodes.personal_default.project', 'episodes.personal_default.retention_days', 'episodes.personal_default.retained_events', // episodes/personal-default.ts: private-by-default local execution history switch (opt-out false/off), source/project binding (defaults to existing 'default' source / 'personal' project), and bounded retention window/event cap on eligible personal host brains
  'proposals.retention_days', 'proposals.max_payload_chars', 'proposals.max_reason_chars', // persistence/memory-proposals.ts: closed-row retention (30 d), payload (1,000) and deny-reason (500) character caps
  'ledger.owner_only', // ledger/store.ts (GST-4183): true or on labels every owner ledger entry for the owner member only, default off
  'value.hourly_usd', 'propose.signals.off', // onboard/propose-estimate.ts: the owner's own hourly rate in USD (0 < rate <= 10000; no default, so no dollars) and signals gbrain propose skips (comma list)
  'ingestion.zip_max_ratio', 'ingestion.max_image_pixels', 'ingestion.snapshot_dir', 'ingestion.inbox_dir', 'ingestion.snapshot_subdir', // converters/guards/{zip-guard,image-guard}.ts & ingestion/snapshot-store.ts (GST-5463): ZIP ratio ceiling (default 200x), HEIC/AVIF pixel ceiling (default 268402689), and inbox snapshot directory overrides
  ...PROPOSE_SIGNALS.map(s => `propose.minutes_per_unit.${s}`), // onboard/propose-estimate.ts: minutes one unit of that job saves (0 < m <= 120; default MINUTES_PER_UNIT)
];
