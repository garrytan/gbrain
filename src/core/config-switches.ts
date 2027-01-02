/**
 * The on/off settings `gbrain config set` writes, and the one way to read them (#13349).
 *
 * `true`, `on`, `yes` and `1` mean on; `false`, `off`, `no` and `0` mean off, in any case. `config set` refuses
 * any other word and stores one spelling, so a new value reads the same everywhere. A value stored by an older
 * release keeps the word it was typed with; readers understand all eight.
 *
 * Two kinds of setting do not take a stored `on` at its word: one that pays for work, and one that opens access or
 * writes outside gbrain. If the release that stored it read `on` as off, it stays off after an upgrade until someone
 * sets it again. `stored_on` lists the words that already turned it on; doctor `config_switch_words` names the rest.
 *
 * Every on/off key under src/ has an entry here; test/config-switches-13349.test.ts fails when one is missing or
 * when a reader compares a value with only some of the eight words.
 */
export interface ConfigSwitch {
  /** What turning it on pays for; `config set` prints it. */
  costs?: string;
  /** The stored words that turn it on, written exactly so. Absent: every on word does. */
  stored_on?: readonly string[];
  /** The stored words count in any case, or in any case and with spaces around them, as they did for the reader of the release that stored them. */
  any_case?: true | 'trimmed';
  /** What any other stored value that is no off word reads as, a blank one included: `off` (the default) or `unset` (the setting's own default). */
  held?: 'off' | 'unset';
  /** The spelling `config set` stores, on first; `true` and `false` when absent. */
  spelling?: readonly [on: string, off: string];
}

const ON_WORDS: readonly string[] = ['true', '1', 'yes', 'on'];
const OFF_WORDS: readonly string[] = ['false', '0', 'no', 'off'];
const ON_OFF = { spelling: ['on', 'off'] } as const;
const TRUE_ONLY = { stored_on: ['true'] } as const;
const SEARCH_WORDS = { stored_on: ['true', '1'], any_case: true } as const;

/** What one on/off word means; undefined for anything else, unset included. */
export function onOffWord(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return undefined;
  const word = raw.trim().toLowerCase();
  return ON_WORDS.includes(word) ? true : OFF_WORDS.includes(word) ? false : undefined;
}

const plain = (...keys: string[]): Record<string, ConfigSwitch> => Object.fromEntries(keys.map(key => [key, {}]));
const paid = (costs: string, more: Omit<ConfigSwitch, 'costs'> = {}): ConfigSwitch => ({ costs, ...more });

/** Listed for `config set` and doctor only; core/search/private-visibility.ts is the one place that reads it. */
const REMOTE_PRIVACY: ReadonlyArray<readonly [string, ConfigSwitch]> = [
  ['search.remote_private_pages', { stored_on: ['visible', 'true', '1'], spelling: ['visible', 'private'] }],
];

export const CONFIG_SWITCHES: Readonly<Record<string, ConfigSwitch>> = {
  // Paid work, on unless turned off.
  'autopilot.auto_drain.enabled': paid('autopilot pays your chat model to extract atoms from new pages, up to its daily cap'),
  'cycle.standing_questions.enabled': paid('the nightly cycle pays your chat model to answer pinned questions again'),
  'cycle.propose_takes.enabled': paid('the nightly cycle pays your chat model to propose takes'),
  'facts.extraction_enabled': paid('saved pages and conversations are sent to your chat model to extract facts'),
  'loops.extraction_enabled': paid('each new email thread is sent to your chat model to find open loops'),
  'maintenance.embed': paid('nightly upkeep embeds new text with your embedding provider'),
  'cycle.grade_takes.enabled': paid('the nightly cycle pays your chat model to grade takes'),
  'cycle.calibration_profile.enabled': paid('the nightly cycle pays your chat model to write calibration notes'),
  'cycle.standing_questions.refresh': paid('the nightly cycle pays your chat model to answer pinned questions again when their sources change'),
  'cycle.extract_atoms.enabled': paid('the nightly cycle pays your chat model to extract atoms', TRUE_ONLY),
  'dream.triage.enabled': paid('each night your chat model sorts new conversations'),
  'mcp.publish_x': paid('agents may search X live, which X charges the owner of the key for'),
  'takes.auto_embed': paid('new takes are embedded with your embedding provider'),
  // Paid work that a stored on word other than these did not start.
  'dream.synthesize.enabled': paid('each night your chat model writes pages from new transcripts', { ...TRUE_ONLY, held: 'unset' }),
  'dream.synthesize.conversation_pages': paid('imported conversations are also given to nightly synthesis, which pays your chat model', { ...TRUE_ONLY, any_case: 'trimmed', held: 'unset' }),
  'dream.patterns.enabled': paid('the nightly cycle pays your chat model to look for patterns', TRUE_ONLY),
  'dream.drift.enabled': paid('the nightly cycle pays your chat model to recheck takes', TRUE_ONLY),
  'dream.auto_think.enabled': paid('the nightly cycle pays your chat model to answer your saved questions', TRUE_ONLY),
  'cycle.synthesize_concepts.enabled': paid('the nightly cycle pays your chat model to write concept pages', TRUE_ONLY),
  'cycle.skillopt.enabled': paid('the nightly cycle pays your chat model to try skill changes', TRUE_ONLY),
  'cycle.synthesize_people.enabled': paid('the nightly cycle pays your chat model to label people', TRUE_ONLY),
  'cycle.conversation_facts_backfill.enabled': paid('the nightly cycle pays your chat model to extract facts from older conversations'),
  'conversation_parser.llm_fallback_enabled': paid('conversations the parser cannot read are sent to your chat model', TRUE_ONLY),
  'autopilot.nightly_quality_probe.enabled': paid('autopilot runs a paid quality test each night', TRUE_ONLY),
  'autopilot.conversation_parser_probe.enabled': paid('autopilot runs a paid parser test each night', TRUE_ONLY),
  'takes.bootstrap_enabled': paid('a takes bootstrap run sends your pages to your chat model', { stored_on: ['true', '1'] }),
  'dedupe.exa': paid('gbrain dedupe with Exa on pays for web searches', { stored_on: ['on'], any_case: 'trimmed', spelling: ['on', 'off'] }),
  embedding_image_ocr: paid('text in imported images is read by a paid model', TRUE_ONLY),
  embedding_multimodal: paid('imported images are embedded with your multimodal provider', TRUE_ONLY),
  'search.reranker.enabled': paid('searches send their results to your reranker', SEARCH_WORDS),
  'search.expansion': paid('searches ask your expansion model for other wordings', SEARCH_WORDS),
  'search.cross_modal.llm_intent': paid('searches ask your expansion model whether an image is meant', SEARCH_WORDS),
  'search.unified_multimodal': paid('searches are embedded with your multimodal provider', SEARCH_WORDS),
  'search.unified_multimodal_only': paid('searches are embedded only with your multimodal provider', SEARCH_WORDS),
  'search.crag_escalation': paid('a weak search is run again with query expansion', TRUE_ONLY),
  'search.crag_think': paid('a weak search may ask your chat model for an answer', TRUE_ONLY),
  // On spends without a price check.
  'cycle.standing_questions.allow_unpriced': paid('pinned questions may use a model with no known price, which no spending cap covers', TRUE_ONLY),
  'dream.budget.allow_unpriced': paid('nightly phases may use a model with no known price, which no spending cap covers'),
  // Paid work that already took every on word.
  'fences.repair.llm': paid('fence repair may ask your chat model, up to its daily cap'),
  chat_fallback_on_refusal: paid('a request your chat model refuses is also sent to the next model of your chain', { ...TRUE_ONLY, held: 'unset' }),
  // Opens access, or changes something the person did not name: a stored word that did nothing keeps doing nothing.
  'access.owner_reads_restricted': { stored_on: ['1'], spelling: ['1', '0'] },
  'access.members_read_lineage': { stored_on: ['1'], spelling: ['1', '0'] },
  ...Object.fromEntries(REMOTE_PRIVACY),
  'mcp.publish_skills': TRUE_ONLY, 'mcp.publish_advisor': TRUE_ONLY, 'mcp.publish_episodes': TRUE_ONLY, 'mcp.publish_memory_settings': TRUE_ONLY,
  'apple_contacts.destructive_writes': { stored_on: ['on'], any_case: 'trimmed', spelling: ['on', 'off'] },
  'apple_contacts.enrich.create_cards': { stored_on: ['true', 'on'], any_case: 'trimmed' },
  'dream.auto_think.allow_unpriced': TRUE_ONLY, 'dream.auto_think.auto_commit': TRUE_ONLY, 'dream.drift.auto_update': TRUE_ONLY,
  'sync.apply_held_deletions': { stored_on: ['true'], any_case: 'trimmed' },
  // Documented with on and off.
  'context.at_risk': ON_OFF, 'graph.edge_validity': ON_OFF, 'google_contacts.identity_links': ON_OFF, 'pages.segmented_storage': ON_OFF,
  'recall.confidence_weighting': ON_OFF, 'recall.group_by_entity': ON_OFF, 'rules.session_start': ON_OFF, 'search.use_chunk_fts': ON_OFF,
  // Kept in ~/.gbrain/config.json.
  ...plain('backup.check_enabled', 'migrate.graduation', 'push.allow_unverified_remote'),
  // The rest.
  ...plain(
    'access.requester_scope_enforce', 'agent.use_gateway_loop', 'auto_chronicle', 'auto_link', 'auto_timeline', 'autopilot.fanout_clamp_to_concurrency', 'autopilot.git_pull',
    'autopilot.incremental_extract_include_frontmatter', 'backup.daily', 'content_sanity.disabled', 'content_sanity.junk_patterns_enabled',
    'content_sanity.prose_check_enabled', 'context.hot_memory.session_only', 'context.private_notes', 'context.proactive_brief', 'cycle.consolidate.enabled',
    'cycle.conversation_facts_backfill.require_parseable_flag', 'cycle.extract_atoms.connector_pages', 'cycle.extract_atoms.write_through',
    'cycle.grade_takes.auto_resolve.enabled', 'cycle.lint.enabled', 'cycle.lint_fix', 'cycle.synthesize_concepts.write_through', 'doctor.background_refresh',
    'dream.attribution_checks', 'dream.propose_takes.attribution_rules', 'dream.quote_verify', 'dream.synthesize.attribution_rules', 'dream.synthesize.link_manifest',
    'dream.synthesize.quote_verify', 'dream.synthesize.summary_file_write', 'dream.write_deferral.enabled', 'embed.restamp.enabled', 'embedding_disabled',
    'entity.name_variants', 'entity.names_references', 'entity.row_page_status', 'entity_identity.union', 'episodes.personal_default.enabled',
    'episodes.personal_default.project', 'eval.capture', 'eval.scrub_pii', 'extraction.date_grounding', 'facts.attribution', 'facts.entity_inference',
    'facts.extraction_junk_filter', 'facts.unbacked_entity_keys', 'feedback.enabled', 'feedback.implicit', 'feedback.influence', 'feedback.learn', 'feedback.rating_prompt',
    'fences.normalize', 'fences.repair.enabled', 'generations.synthesis.retire_previous', 'google.gmail.redact_credentials', 'import.require_configured_root',
    'learning.note.push', 'ledger.owner_only', 'libraries.default_search', 'line_grammar.allow_undeclared_types', 'line_grammar.effective_ranges', 'line_grammar.enabled',
    'link_resolution.cross_source', 'link_resolution.global_basename', 'loops.updates_require_reciprocity', 'maintenance.auto', 'mcp.allow_session_widen',
    'mcp.remote_auto_links', 'memory.core.enabled', 'memory.pressure.enabled', 'memory_moment.bounded_response', 'memory_moment.pre_action_check',
    'memory_moment.rule_resolution', 'memory_moment.select_or_silent', 'mentions.auto_link', 'mentions.multiword_aliases', 'mentions.newer_on_cards', 'mentions.sibling_merge',
    'persistence.drift_classifier_shadow', 'persistence.fast_import_ahead', 'persistence.preadmit_cache', 'persistence.preparation_deadlines', 'persistence.refresh_barrier',
    'persistence.single_consumer', 'persistence.single_write_group', 'persistence.three_way_head_fence', 'persistence.uncommitted_precheck', 'planner.auto_analyze',
    'put_page.similar_pages', 'schema.type_warnings', 'search.adaptive_return', 'search.autocut', 'search.cache.enabled', 'search.collapse',
    'search.contextual_retrieval_disabled', 'search.demote_generated', 'search.entity_anchoring', 'search.evidence_date_header', 'search.evidence_tail_trim',
    'search.evidence_titles', 'search.fact_source_pages', 'search.graph_signals', 'search.intentWeighting', 'search.keywordOrFallback', 'search.keyword_phrase',
    'search.mcp_keyword_only', 'search.qualified_aliases', 'search.query_facts_arm', 'search.query_facts_block', 'search.rank_priors', 'search.relational_orient_onehop',
    'search.relational_planner', 'search.relational_retrieval', 'search.saved_facts_supersede', 'search.supersession_promote', 'search.temporal_fact_reserve',
    'search.title_qualified', 'search.track_retrieval', 'search.vector_bits_index', 'search.vector_halfvec_index',
    'search.vector_legacy_guard', 'serve.cli_socket', 'serve.vector_prewarm', 'shared_skills.migration.enabled', 'skillopt.capture_enabled', 'skillopt.models_strict',
    'sources.refresh_publish_diverged', 'storage.git_lfs', 'sync.bulk', 'sync.federated_v2', 'sync.foreground_priority', 'sync.git_first_commit_dates',
    'sync.include_working_tree', 'sync.job_drain', 'sync.level_reuse', 'sync.on_commit', 'sync.origin_twins.auto_resolve', 'sync.slug_conflicts.auto_remove',
    'sync.waive_batch', 'sync.write_through', 'think.quote_verify', 'think.trajectory_enabled', 'transcripts.archive.enabled', 'transcripts.codex.include_guardian',
    'visibility.honor_aliases', 'wanted_pages.enabled', 'wanted_pages.remote', 'write_gate.orphan_sweep', 'writer.lint_on_put_page',
  ),
};

/** Switches named per source, provider or job. */
const SWITCH_FAMILIES: ReadonlyArray<readonly [RegExp, ConfigSwitch]> = [
  [/^connectors\.[^.]+\.auto_sync$/, {}],
  [/^minions\.coalesce_params\..+$/, {}],
  [/^persistence\.adopt_local_edits\.source\..+$/, {}],
  [/^sources\.auto_reconcile\.source\..+$/, {}],
  [/^sync\.apply_held_deletions\.source\..+$/, { stored_on: ['true'], any_case: 'trimmed' }],
];

export function configSwitch(key: string): ConfigSwitch | undefined {
  return Object.hasOwn(CONFIG_SWITCHES, key) ? CONFIG_SWITCHES[key] : SWITCH_FAMILIES.find(([family]) => family.test(key))?.[1];
}

/** How a stored value reads: true, false, or undefined when it is unset or no on/off word (the reader's default applies). A setting with `stored_on` reads any other value, a blank one included, as `held` says. */
export function switchWord(key: string, raw: string | null | undefined): boolean | undefined {
  const word = onOffWord(raw);
  const entry = configSwitch(key);
  if (raw == null || word === false || !entry?.stored_on) return word;
  const lower = raw.toLowerCase();
  if (entry.stored_on.includes(entry.any_case === 'trimmed' ? lower.trim() : entry.any_case ? lower : raw)) return true;
  return entry.held === 'unset' ? undefined : false;
}

/** A switch as the brain has it now, `fallback` when it is unset. A failed read throws, as getConfig does. */
export async function readSwitch(engine: { getConfig(key: string): Promise<string | null> }, key: string, fallback: boolean): Promise<boolean> {
  return switchWord(key, await engine.getConfig(key)) ?? fallback;
}

/** A yes that must be the owner's own: only `true`, which `config set` stores for every on word. Another on word an older gbrain stored was no yes then and is none now. */
export const switchConfirmed = (stored: string | null): boolean => stored === 'true';

/** What `config set` stores for a value typed for a switch, or why it stores nothing; null when the key is no switch. */
export function switchValueToStore(key: string, typed: string): { value: string; costs?: string } | { refusal: string } | null {
  const entry = configSwitch(key);
  if (!entry || typed.trim() === '') return null;
  const [on, off] = entry.spelling ?? ['true', 'false'];
  const word = typed.trim().toLowerCase();
  const meant = word === on ? true : word === off ? false : onOffWord(word);
  if (meant === undefined) return { refusal: `${key} must be ${on} or ${off}` };
  return { value: meant ? on : off, ...(meant && entry.costs ? { costs: entry.costs } : {}) };
}

export interface StoredSwitchProblem {
  key: string;
  value: string;
  /** `held`: an on word that does not turn this setting on. `unknown`: no on/off word at all. */
  kind: 'held' | 'unknown';
  costs?: string;
}

/** The stored switch values that do not do what they say, from one snapshot of the config table. */
export function storedSwitchProblems(config: Readonly<Record<string, string>>): StoredSwitchProblem[] {
  const out: StoredSwitchProblem[] = [];
  for (const key of Object.keys(config).sort()) {
    const entry = configSwitch(key);
    const value = config[key];
    if (!entry || value == null || value.trim() === '') continue;
    const word = onOffWord(value);
    if (word === false || switchWord(key, value) === true || value.trim().toLowerCase() === entry.spelling?.[1]) continue;
    out.push({ key, value, kind: word ? 'held' : 'unknown', ...(entry.costs ? { costs: entry.costs } : {}) });
  }
  return out;
}
