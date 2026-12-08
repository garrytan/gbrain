/**
 * What a member key may read from the brain's config table over the served wire (multi-user trunk; ruling
 * EMBER-mu2-srcconfig-A:0335-PST). The config table holds behaviour settings a member's client needs (search, models,
 * trust policy) next to owner-only state: provider API keys, the owner token list, approval receipts, local paths,
 * spend ledgers and per-source settings of sources outside a member's grant.
 *
 * Every row classes one key (`key`) or every key under a prefix (`prefix: true`), for a remote member-key caller only:
 *  - `member`: readable;
 *  - `source`: a per-source key (`<prefix><source id>`), readable only when that source is in the caller's grant;
 *  - `owner`: refused.
 * The most specific row wins: an exact key, then the longest prefix. A key no row classes is owner-only (refused), so a
 * new key is closed until it is classed here. A `member` prefix row covers only keys the config registry knows
 * (src/core/config.ts KNOWN_CONFIG_KEYS, or a KNOWN_CONFIG_KEY_PREFIXES template the table classes `member`); any other
 * key under it, such as a value an owner stored under an unregistered name, is owner-only too. test/rust-served-config-classes.test.ts fails when a key the config
 * registries list (src/core/config.ts KNOWN_CONFIG_KEYS and KNOWN_CONFIG_KEY_PREFIXES, and the internal state and
 * template prefixes of test/helpers/config-reader-registry.ts) has no row.
 */

import { KNOWN_CONFIG_KEYS, KNOWN_CONFIG_KEY_PREFIXES } from '../../config.ts';

export type ConfigReadClass = 'member' | 'source' | 'owner';

export interface ConfigClassRow { key: string; prefix?: true; class: ConfigReadClass; why: string }

const member = (key: string, why: string): ConfigClassRow => ({ key, class: 'member', why });
const memberUnder = (key: string, why: string): ConfigClassRow => ({ key, prefix: true, class: 'member', why });
const owner = (key: string, why: string): ConfigClassRow => ({ key, class: 'owner', why });
const ownerUnder = (key: string, why: string): ConfigClassRow => ({ key, prefix: true, class: 'owner', why });
const perSource = (key: string, why: string): ConfigClassRow => ({ key, prefix: true, class: 'source', why });

const READ_SETTING = 'a read-path behaviour setting a member\'s client applies to its own reads';
const OWNER_JOB = 'a setting or ledger of a job only the brain owner runs';
const SECRET = 'a provider credential';
const LOCAL_PATH = 'a path or binding on the brain owner\'s machine';

/** The closed table. Keep rows grouped by family; a reviewer reads `why`. */
export const CONFIG_CLASS_ROWS: readonly ConfigClassRow[] = Object.freeze([
  // Credentials and connection settings.
  ...['openai_api_key', 'anthropic_api_key', 'openrouter_api_key', 'voyage_api_key', 'dashscope_api_key', 'deepseek_api_key',
    'litellm_api_key', 'together_api_key', 'google_api_key', 'azure_openai_api_key'].map(k => owner(k, SECRET)),
  ...['azure_openai_endpoint', 'azure_openai_deployment', 'azure_openai_use_entra', 'provider_base_urls', 'provider_chat_options']
    .map(k => owner(k, 'a provider endpoint or option of the brain owner\'s model account')),
  ownerUnder('provider_base_urls.', 'a provider endpoint of the brain owner\'s model account'),
  ownerUnder('provider_chat_options.', 'a provider option of the brain owner\'s model account'),
  owner('database_url', 'the database connection string'),
  owner('database_path', LOCAL_PATH),
  ownerUnder('rust_server.', 'the served brain\'s owner and probe token lists and their expiries'),
  // Approvals, receipts and other principals' state.
  ownerUnder('policy.', 'owner policy approvals and action approvals'),
  member('policy.enforcement', 'whether the owner-approved agent policy is enforced, a rule every caller is held to'),
  member('policy.tool_map', 'the owner-approved tool-to-policy map, the rules every caller is held to (no rows)'),
  ownerUnder('rules.confirmed.approval.', 'owner rule confirmation receipts'),
  ownerUnder('correct.', 'correction leases and receipts, which name pages'),
  ownerUnder('consent.', 'the owner\'s paid-work preapprovals'),
  ownerUnder('oauth.', 'OAuth client registration settings'),
  // Read-path settings a member's client applies.
  memberUnder('search.', READ_SETTING), memberUnder('models.', READ_SETTING), memberUnder('trust.', READ_SETTING),
  memberUnder('agent.', READ_SETTING), memberUnder('ai.', READ_SETTING), memberUnder('recall.', READ_SETTING),
  memberUnder('think.', READ_SETTING), memberUnder('context.', READ_SETTING), memberUnder('memory.', READ_SETTING),
  memberUnder('feedback.', READ_SETTING), memberUnder('facts.', READ_SETTING), memberUnder('takes.', READ_SETTING),
  memberUnder('entity.', READ_SETTING), memberUnder('entity_identity.', READ_SETTING),
  memberUnder('mentions.', READ_SETTING),
  memberUnder('link_resolution.', READ_SETTING), memberUnder('visibility.', READ_SETTING), memberUnder('write_gate.', READ_SETTING),
  memberUnder('writer.', READ_SETTING), memberUnder('line_grammar.', READ_SETTING), memberUnder('pages.', READ_SETTING),
  memberUnder('versions.', READ_SETTING), memberUnder('extraction.', READ_SETTING), memberUnder('fences.', READ_SETTING),
  memberUnder('generations.', READ_SETTING), memberUnder('schema.', READ_SETTING), memberUnder('content_sanity.', READ_SETTING),
  memberUnder('emotional_weight.', READ_SETTING), memberUnder('graph.', READ_SETTING), memberUnder('embedding_columns.', READ_SETTING),
  memberUnder('fts.', READ_SETTING), memberUnder('health.', READ_SETTING), memberUnder('hooks.', READ_SETTING),
  memberUnder('import.', READ_SETTING), memberUnder('planner.', READ_SETTING), memberUnder('purge.', READ_SETTING),
  memberUnder('put_page.', READ_SETTING), memberUnder('rules.', READ_SETTING), memberUnder('secrets.', READ_SETTING),
  memberUnder('spend.', READ_SETTING), memberUnder('wanted_pages.', READ_SETTING), memberUnder('migrate.', READ_SETTING),
  memberUnder('people.', READ_SETTING), memberUnder('proposals.', READ_SETTING), memberUnder('propose.', READ_SETTING),
  memberUnder('orphans.', READ_SETTING), memberUnder('conversation_parser.', READ_SETTING), memberUnder('ledger.', READ_SETTING),
  memberUnder('brain.', READ_SETTING), memberUnder('value.', READ_SETTING),
  memberUnder('access.', 'the brain\'s access settings, which every caller\'s policy is built from (no rows)'),
  memberUnder('persistence.', 'write and admission limits every writer is held to'),
  memberUnder('engine.', 'the engine and its multi-user switch'),
  memberUnder('embedding_migration.', 'the embedding column migration state search reads'),
  memberUnder('_internal.', 'a link extraction generation counter caches key on'),
  memberUnder('code.', 'a code cluster generation counter caches key on'),
  // GST-5463: ingestion runtime knobs (zip ratio, image pixels, snapshot directories) a member's client applies.
  memberUnder('ingestion.', READ_SETTING),
  memberUnder('mcp.', 'MCP dispatch behaviour settings'),
  ...['engine.rust.multiuser', 'access.serves_derived', 'access.serves_since', 'access.restrictions_present',
    '_internal.link_extraction_generation', 'code.cluster_generation', 'embedding_migration.state', 'embedding_migration.completed',
    'trust.kill_switch'].map(k => member(k, 'state gbrain writes itself that every caller\'s reads or writes depend on (no rows)')),
  ...['engine', 'embedding_model', 'embedding_dimensions', 'embedding_disabled', 'embedding_multimodal', 'embedding_multimodal_model',
    'embedding_query_prefix', 'embedding_image_ocr', 'embedding_image_ocr_model', 'embedding_columns', 'search_embedding_column',
    'expansion_model', 'chat_model', 'chat_fallback_chain', 'chat_fallback_on_refusal', 'schema_pack', 'link_resolution',
    'auto_chronicle', 'auto_link', 'auto_timeline', 'version', 'schema_migration_timeout', 'protocol_installed_at']
    .map(k => member(k, READ_SETTING)),
  // Owner-side exceptions inside member families.
  owner('mcp.skills_dir', LOCAL_PATH), owner('mcp.stdio_member', 'the member the owner\'s stdio connection acts as'),
  owner('mcp.stdio_may_act_for', 'whom the owner\'s stdio connection may act for'),
  owner('persistence.writer_admin_lock', 'the owner writer administration lock'),
  ownerUnder('persistence.maintenance.', OWNER_JOB), ownerUnder('persistence.true_up.', OWNER_JOB),
  owner('persistence.database_only_sources', 'the list of database-only sources, which names sources outside a grant'),
  owner('embedding_image_ocr_max_images', OWNER_JOB), owner('embedding_image_ocr_max_usd', OWNER_JOB),
  owner('facts.drain_state', OWNER_JOB), ownerUnder('facts.absorb_retry.', OWNER_JOB),
  owner('trust.backfill_completed_at', OWNER_JOB),
  ownerUnder('ledger.dispatched.', 'the open-hold index of the action ledger, whose values are ledger page slugs'),
  owner('mentions.exclude_slugs', 'page slugs the owner keeps out of mention linking, which can name pages outside a grant '
    + '(a member key\'s entity card then reports its references unread)'),
  owner('mentions.alias_deny', 'names the owner keeps out of mention linking, which can name people or pages outside a grant'),
  owner('orphans.exclude_slugs', 'page slugs the owner keeps out of orphan reports, which can name pages outside a grant'),
  // Owner jobs, ledgers, paths and integrations.
  ...['dream.', 'cycle.', 'chronicle.', 'autopilot.', 'minions.', 'pace.', 'self_upgrade.', 'decide.', 'connectors.', 'backup.',
    'doctor.', 'dedupe.', 'derive.', 'embed.', 'maintenance.', 'pricing.', 'push.', 'integrations.', 'identity.', 'learning.',
    'loops.', 'apple.', 'apple_contacts.', 'google.', 'google_contacts.', 'skills.', 'skillopt.', 'skillpack.', 'shared_skills.',
    'serve.', 'storage.', 'eval.', 'at_risk.', 'onboarding.', 'enrich_thin.', 'grade_takes.', 'heal.', 'notices.', 'page_state.',
    'backfill.', 'brainstorm.', 'sync.', 'transcripts.', 'sources.'].map(k => ownerUnder(k, OWNER_JOB)),
  ...['eval', 'storage', 'sync', 'artifacts_sync_mode', 'cross_project_learnings', 'mcp_surface', 'remote_mcp', 'ocr_attempted',
    'ocr_succeeded', 'ocr_failed_no_key', 'ocr_failed_other', 'ocr_skipped_budget'].map(k => owner(k, OWNER_JOB)),
  member('sync.slug_root_mode', 'how slugs map to paths, which reads resolve with'),
  member('sources.default', 'the brain\'s default source id; its value must name a granted source (VALUE_NAMES_SOURCE)'),
  // Per-source keys: readable for a source in the caller's grant.
  perSource('schema_pack.source.', 'a source\'s schema pack'),
  perSource('transcripts.archive.audience.', 'a source\'s transcript archive audience'),
  perSource('transcripts.archive.rescope_capped.', 'a source\'s transcript archive rescope cap'),
  perSource('transcripts.archive.pinned_timezone.', 'a source\'s pinned archive timezone'),
  perSource('sync.max_deletes.source.', 'a source\'s sync delete cap'),
  perSource('sync.max_delete_ratio.source.', 'a source\'s sync delete ratio cap'),
  perSource('sync.apply_held_deletions.source.', 'a source\'s held-deletion setting'),
  perSource('persistence.adopt_local_edits.source.', 'a source\'s local-edit adoption setting'),
  perSource('sources.auto_reconcile.source.', 'a source\'s reconcile setting'),
]);

/** The row that classes `key`: an exact row, else the longest prefix row; undefined when none does. */
export function configClassRow(key: string): ConfigClassRow | undefined {
  let best: ConfigClassRow | undefined;
  for (const row of CONFIG_CLASS_ROWS) {
    if (row.prefix ? !key.startsWith(row.key) : key !== row.key) continue;
    if (!row.prefix) return row;
    if (!best || row.key.length > best.key.length) best = row;
  }
  return best;
}

const KNOWN_KEYS: ReadonlySet<string> = new Set(KNOWN_CONFIG_KEYS);

/** Whether the config registry knows `key`: a listed key, or a key under a listed template the table classes `member`. */
function registeredMemberKey(key: string): boolean {
  return KNOWN_KEYS.has(key) || KNOWN_CONFIG_KEY_PREFIXES.some(p => key.startsWith(p) && configClassRow(p)?.class === 'member');
}

/** Whether a member key with source grant `grant` may read config key `key`. */
export function memberMayReadConfig(key: string, grant: ReadonlySet<string>): boolean {
  const row = configClassRow(key);
  if (!row || row.class === 'owner') return false;
  if (row.class === 'source') return grant.has(key.slice(row.key.length));
  return !row.prefix || registeredMemberKey(key);
}

/** Member-readable keys whose value is a source id: a member key reads the value only when it names a granted source. */
export const VALUE_NAMES_SOURCE: ReadonlySet<string> = new Set(['sources.default']);

/** Whether a member key with source grant `grant` may see `value`, read from config key `key`. */
export function memberMayReadConfigValue(key: string, value: string | null, grant: ReadonlySet<string>): boolean {
  if (!VALUE_NAMES_SOURCE.has(key) || value === null || !value.trim()) return true;
  return grant.has(value.trim());
}
