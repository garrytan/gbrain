#!/usr/bin/env bun
/**
 * Exports everything readable in a brain of the retired first Rust engine: every record as JSON, and pages as Markdown too.
 *
 *   bun scripts/recover-rust-brain.ts <brain.rust folder or gbrain-rust backup> --to <new folder>
 *
 * It needs no engine and no download, and works on every platform Bun runs on. It copies the record file, reads the copy
 * read-only (scripts/lib/redb-reader.ts checks every page's checksum) and never opens the original for writing. Every
 * record is exported with every field it has, except that login secrets are blanked; a record it cannot read is named, the
 * manifest says the export is not complete, and the exit code is 4. It does not judge who could read a record or whether one
 * is still true: all of the export is for the owner, and each Markdown page is marked private and has no facts or takes table. Guide: docs/guides/recover-old-rust-brain.md.
 *
 * Exit: 0 complete, 1 nothing exported (the reason is on stderr), 2 usage, 4 exported but some records could not be read.
 */
import { chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import type { Page } from '../src/core/types.ts';
import { normalizeSlug } from '../src/core/utils.ts';
import { MEMBER_PAGE_PREFIX, SCOPE_PAGE_SLUG } from '../src/core/access/principals.ts';
import { isBackupArchiveFile, readBackupArchive, readBackupManifest } from '../src/core/backup/archive.ts';
import { protectNewBackupPath } from '../src/core/backup/private-path.ts';
import { isValidSourceId } from '../src/core/source-id.ts';
import { resolveMaxWalkDepth } from '../src/commands/import.ts';
import { isSyncable } from '../src/core/sync.ts';
import { managedImportContent } from '../src/core/persistence/import-prepare.ts';
import { isOpPageSlug } from '../src/core/page-slug-grammar.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { isReservedSkillBundlePath } from '../src/core/skill-reserved-paths.ts';
import { slugPortabilityProblem } from '../src/core/portable-slug.ts';
import { openRedbTable, type RedbTable } from './lib/redb-reader.ts';

const DOCS = 'docs/guides/recover-old-rust-brain.md';
const AGENT = `${DOCS}#let-your-agent-read-the-pages`;
/**
 * The store formats this script reads: 7, 20 and 25 for a brain, 19, 26 and 28 for a shadow copy of one. That is every format a
 * release wrote except 5, which v0.60.766.0 wrote only in shadow copies.
 */
const READ_FORMATS: readonly number[] = [7, 19, 20, 25, 26, 28];

/** The version of this export's layout, in manifest.json. Raise it when a file or field changes its meaning. */
export const EXPORT_VERSION = 1;

/**
 * Every record type the engine had, by the first key byte and, after the colon, the second in hex. A name alone means the
 * second byte is data. The names are those of the tables a Postgres brain keeps the same rows in, where it has one. The
 * list covers every type of all six formats: the key constants of the releases that wrote them differ only in `x:04`,
 * which in format 7 also held the shared-skill token secret.
 */
const RECORD_TYPES = `
0 guest_sources
1 reason_purge_tombstones
3 01:secret_store 04:secret_store_occurrence
4 people_promotion_receipts
A 01:takes 03:synthesis_evidence 05:take_grade_cache 06:take_horizons 07:take_nudge_log 08:take_proposals 0a:extract_rollup_7d
B 62:page_embedding_budget
C config
E timeline_entries
F 01:facts 08:open_loops 0a:fact_relink_attempts 0c:page_purges 0d:page_facts_reconcile 0f:fact_purges 10:take_purges 11:loop_suppressions
H 01:code_edges
J write_requests
K chunks
L links
M store_metadata
N ontology
P pages
Q 01:contradiction_runs 03:contradiction_cache 04:link_edge_proposals
S sources
V page_versions
W local_writers
Y dream_verdicts
Z 01:eval_candidates 02:eval_capture_failures 10:decide_state 11:decide_spend 13:decide_receipts 15:decide_calibrations 20:calibration_profiles 30:decide_proposals 38:decide_review_proposals 3c:decide_review_queue 3d:decide_sweep_deferred
a 01:search_telemetry 02:mcp_request_log 03:mcp_request_log_rollup 04:retrieval_events 05:retrieval_event_pages 06:retrieval_event_links 07:retrieval_feedback 08:retrieval_weights 09:budget_ledger 0a:budget_reservations 0b:chat_usage_log 0c:context_volunteer_events 0e:chronicle_page_state 0f:chronicle_judge_reservations 11:access_read_log 12:migration_impact_log
b 01:page_body_segment_texts 02:page_body_manifest 03:page_body_stagings 04:page_body_derivations 05:page_body_state 09:page_body_purge_sweeps
d 01:persistence_counters 02:op_checkpoints 03:persistence_topology_changes 05:persistence_effects 07:op_checkpoint_paths 08:sync_notifier 09:persistence_worktrees 10:persistence_worktree_refreshes
e page_extraction
f dream_synthesis_completions
g 01:code_traversal_cache
h 01:derived_generations 03:derived_generation_items 04:derived_generation_attempts 05:derived_generation_valve 08:derived_generation_activations 0a:derivation_inputs 0c:needs_rederive
i 01:entity_identities 03:identity_reviews
k 01:slug_aliases 02:page_aliases 04:contextual_retrieval_state 06:slug_rename_history
m 01:minion_jobs 05:minion_inbox 07:cycle_locks 08:minion_attachments 10:wake_watches 13:wake_forgets 15:wake_terms 16:wake_crons 17:wake_cron_runs 18:subagent_messages 19:subagent_tool_executions 20:mcp_spend_reservations 24:lease_pressure 28:mcp_spend_log 2a:oauth_clients 2b:access_tokens 2c:oauth_tokens 2d:oauth_codes 2e:oauth_grant_audit 2f:pinned_questions
n ingest_log
p 01:page_retrievals
q link_records
r 01:raw_data 02:files
s salience
t 01:fact_withdrawals 02:write_gate_receipts 04:write_gate_holds 06:trust_proposals 09:belief_events 0a:belief_lifetimes 0c:belief_redactions 0e:page_label_guards 0f:trust_allow_rules
x 01:access_members 02:access_groups 03:access_group_members 04:access_member_links 05:shared_skill_members 06:shared_skill_batches 07:shared_skill_policies 08:shared_skill_policy_audit 09:shared_skill_heads 0a:shared_skill_revisions 0b:shared_skill_leases 0c:shared_skill_packs 0d:shared_skill_token_secret
y session_state
z 01:access_policy_state 02:access_folder_rules 03:access_pending_coverage 04:access_policy_revisions 05:access_rule_stamps 06:access_migrations
~ 65:page_extraction_state 67:guest_marks 70:guest_promotions
`;
/** Lookup entries, id counters, vectors and the queue of search text to rebuild: each repeats a record above or is computed from one. */
const INDEX_TYPES = 'D G I O R T U X j l o 3:02,03,05,06 A:02,04,09 B:63,67,6b,73,74 F:02,03,04,05,06,07,09,0b,12 H:02,03,04,05,06 Q:02,05 Z:12,14,21,31,32,39 a:0d,10,13,14 b:06,07,08,0a d:04,06 g:02,03 h:02,06,07,09,0b i:02 k:03,05 '
  + 'm:00,02,03,04,06,09,11,14,1a,1b,1c,21,22,25,26,27,29,30 r:03 t:03,05,07,08,0b,10 u ~:6b';

/** Record type by key prefix in hex, one byte or two; null for an index entry. */
const TYPES = new Map<string, string | null>();
const tagHex = (tag: string): string => tag.charCodeAt(0).toString(16);
for (const line of RECORD_TYPES.trim().split('\n')) {
  const [tag, ...types] = line.split(' ') as [string, ...string[]];
  for (const type of types) { const [second, name] = type.split(':'); TYPES.set(tagHex(tag) + (name ? second : ''), name ?? second!); }
}
for (const type of INDEX_TYPES.split(' ')) { const [tag, seconds] = type.split(':'); for (const second of seconds?.split(',') ?? ['']) TYPES.set(tagHex(tag!) + second, null); }

/** Login secrets, useless outside the old server: these fields are replaced by OMITTED, and the rest of the record is exported. */
const SECRET_FIELDS = /"(client_secret_hash|token_hash|code_hash|code_challenge|state|credential_hash|token_secret)":"(?:[^"\\]|\\.)*"/g;
const OMITTED = '[omitted login secret]';
const CREDENTIAL_TYPES = new Set(['oauth_clients', 'access_tokens', 'oauth_tokens', 'oauth_codes', 'local_writers', 'shared_skill_token_secret']);
/** Types whose key is the secret. */
const SECRET_KEYS = new Set(['oauth_tokens', 'oauth_codes']);

export class RecoverError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

/** What manifest.json holds, with `files` and `source` added. */
export interface RecoverSummary {
  export_version: number;
  /** Every record was read. False when `unreadable` names anything. */
  complete: boolean;
  format_version: number;
  schema_version: number;
  brain_id: string;
  /** The folder is a shadow copy: its pages, facts and links were copied from a Postgres or PGLite brain. */
  shadow_copy: boolean;
  /** When the backup was made; null for a brain folder. */
  backup_made_at: string | null;
  /** Why this may be an older state of the brain, in which a page removed later still counts as live. When it says anything, the live pages are in pages-to-check/, not pages/. */
  check_first: string[];
  records: number;
  /** Pages in pages/ or pages-to-check/, in deleted-pages/ and in hidden-pages/. */
  pages: { live: number; deleted: number; hidden: number };
  /** Pages that were not deleted, but that the old brain did not show. An import would show them again. */
  hidden_pages: Array<{ id: number; source_id: string; slug: string; reason: string }>;
  /** Pages `gbrain import` would skip or save under another slug, so they are in `_by-id/` and have to be saved by hand. */
  pages_by_id: Array<{ id: number; source_id: string; slug: string; file: string }>;
  /** Pages whose Markdown lacks its facts or takes table, so that an import cannot make a fact current again that the brain says ended. pages-with-tables.jsonl has their text as it was stored. */
  tables_left_out: Array<{ id: number; source_id: string; slug: string; rows: number }>;
  tables_left_out_total: { pages: number; rows: number };
  /** Pages whose text holds a line that gbrain reads as the start of the timeline. An import keeps all of the text, but puts what follows that line in the timeline. */
  text_read_as_timeline: Array<{ id: number; source_id: string; slug: string }>;
  /** Records per type, one line each in records/<type>.jsonl. */
  exported: Record<string, number>;
  /** Lines of records/index-entries.jsonl. */
  index_entries: number;
  /** Records per type that were exported without their login secret. */
  secrets_omitted: Record<string, number>;
  unreadable: Array<{ kind: string; key_hex: string; reason: string }>;
}

interface StoreFormat { format_version: number; schema_version: number; brain_id: string }
export const newSummary = (format: StoreFormat): RecoverSummary => ({
  export_version: EXPORT_VERSION, complete: false, format_version: format.format_version, schema_version: format.schema_version, brain_id: format.brain_id, shadow_copy: false, backup_made_at: null, check_first: [], records: 0,
  pages: { live: 0, deleted: 0, hidden: 0 }, hidden_pages: [], pages_by_id: [], tables_left_out: [], tables_left_out_total: { pages: 0, rows: 0 }, text_read_as_timeline: [], exported: {}, index_entries: 0, secrets_omitted: {}, unreadable: [],
});

interface Body { generation: number; bytes: number | null }
interface ManifestRow { pageId: number; genFrom: number; genTo: number | null; seq: number; region: string; sourceId: string; sha256: string; stagingId: string | null }
/** What the export of one record needs from other records, read in a first pass. */
interface Context {
  slugs: Map<number, { source_id: string; slug: string }>;
  /** Page id by `<source> NUL <slug>`, of every page that has a record. */
  pageIds: Map<string, number>;
  deletedPages: Set<number>;
  archivedSources: Set<string>;
  /** What a purge hid until it was derived again, by `<table> NUL <row id>`. */
  heldByPurge: Set<string>;
  /** The withdrawal and purge ledgers: who a claim was withdrawn or purged for, by `<source> NUL <visibility> NUL <claim hash>`, and every `<source> NUL <visibility>` in them. */
  withdrawals: Map<string, Array<{ subject: string; purge: boolean }>>;
  withdrawnFrom: Set<string>;
  bodies: Map<number, Body>;
  manifest: Map<number, ManifestRow[]>;
}

const asText = (b: Buffer): string | null => { const s = b.toString('utf8'); return Buffer.from(s, 'utf8').equals(b) ? s : null; };
const parseRecord = (value: Buffer): Record<string, any> | null => {
  if (value[0] !== 0x7B) return null;
  try { return JSON.parse(value.toString('utf8')); } catch { return null; }
};
const addTo = <K, V>(lists: Map<K, V[]>, key: K, value: V): void => { const list = lists.get(key); if (list) list.push(value); else lists.set(key, [value]); };
const plainText = (value: Buffer): string | null => { const text = asText(value); return text === null ? null : JSON.stringify(text); };
const isJson = (value: Buffer): boolean => { const text = asText(value); if (text === null) return false; try { JSON.parse(text); return true; } catch { return false; } };

/** The type of a record, null for an index entry, undefined for one this script does not know. */
function typeOf(key: Buffer): string | null | undefined {
  const type = TYPES.has(key.toString('hex', 0, 1)) ? TYPES.get(key.toString('hex', 0, 1)) : TYPES.get(key.toString('hex', 0, 2));
  // The belief families keep their lookup entries under a third byte.
  if (type?.startsWith('belief_')) return key[2] === 0 ? type : type === 'belief_events' && key[2] === 2 ? 'belief_commit_marks' : null;
  // `q <source> \0` holds three tables, told apart by the next byte.
  if (type === 'link_records') return ({ R: 'link_relationships', T: 'link_transitions', W: 'wanted_links' } as Record<string, string>)[String.fromCharCode(key[key.indexOf(0) + 1] ?? 0)];
  return type;
}
/** The text parts of a key after its type bytes, when the whole key is text. A record that has no value of its own is only these parts. */
function keyParts(key: Buffer): string[] | null {
  const rest = asText(key.subarray(TYPES.has(key.toString('hex', 0, 1)) ? 1 : 2));
  return rest === null || /[\x01-\x1f]/.test(rest) ? null : rest.split('\0');
}

const metadata = (table: RedbTable, name: string): Array<[string, Buffer]> => [...table.entries(Buffer.from(`M${name}`))].map(([key, value]) => [key.toString('utf8', 1), value]);

function readContext(table: RedbTable, summary: RecoverSummary): Context {
  summary.shadow_copy = metadata(table, 'shadow_seed').length > 0;
  const ctx: Context = { slugs: new Map(), pageIds: new Map(), deletedPages: new Set(), archivedSources: new Set(), heldByPurge: new Set(), withdrawals: new Map(), withdrawnFrom: new Set(), bodies: new Map(), manifest: new Map() };
  for (const [key, value] of table.entries(Buffer.from('I'))) {
    const target = value.toString('utf8'), nul = target.indexOf('\0');
    if (key.length === 9 && nul > 0) ctx.slugs.set(Number(key.readBigUInt64BE(1)), { source_id: target.slice(1, nul), slug: target.slice(nul + 1) });
  }
  for (const [, value] of table.entries(Buffer.from('S'))) { const source = parseRecord(value); if (source?.archived === true) ctx.archivedSources.add(source.id); }
  for (const [key] of table.entries(Buffer.from([0x68, 0x0C]))) ctx.heldByPurge.add(key.toString('utf8', 2));
  for (const [key, value] of table.entries(Buffer.from([0x62, 0x05]))) {
    const state = parseRecord(value);
    if (state?.body_storage === 'segmented') ctx.bodies.set(Number(key.readBigUInt64BE(2)), { generation: state.body_generation, bytes: state.body_bytes ?? null });
  }
  if (ctx.bodies.size > 0) for (const [, value] of table.entries(Buffer.from([0x62, 0x02]))) {
    const row = parseRecord(value) as ManifestRow | null, body = row && ctx.bodies.get(row.pageId);
    if (!row || !body || row.stagingId || row.genFrom > body.generation || (row.genTo != null && row.genTo <= body.generation)) continue;
    addTo(ctx.manifest, row.pageId, row);
  }
  for (const [, value] of table.entries(Buffer.from('P'))) {
    const record = parseRecord(value);
    if (!record) continue;
    ctx.slugs.set(record.id, { source_id: record.source_id, slug: record.slug });
    ctx.pageIds.set(`${record.source_id}\0${record.slug}`, record.id);
    if (record.deleted_at_us != null) ctx.deletedPages.add(record.id);
  }
  for (const purge of [false, true]) for (const [key] of table.entries(Buffer.from(purge ? [0x46, 0x0F] : [0x74, 0x01]))) {
    const [source, visibility, subject, hash] = key.toString('utf8', 2).split('\0') as [string, string, string, string];
    addTo(ctx.withdrawals, `${source}\0${visibility}\0${hash}`, { subject, purge });
    ctx.withdrawnFrom.add(`${source}\0${visibility}`);
  }
  return ctx;
}

/** The two body columns of a page. */
function bodyOf(table: RedbTable, ctx: Context, page: Record<string, any>): { truth: string; timeline: string } {
  if (ctx.bodies.has(page.id)) return segmentedBody(table, ctx, page.id);
  if (typeof page.compiled_truth !== 'string') throw new Error('the page has no body text');
  return { truth: page.compiled_truth, timeline: page.timeline ?? '' };
}

/** The two body columns of a page stored in segments, put back together and checked against each segment's hash. */
function segmentedBody(table: RedbTable, ctx: Context, pageId: number): { truth: string; timeline: string } {
  // Generation 0: the page was created and no body was ever published for it.
  if (ctx.bodies.get(pageId)?.generation === 0) return { truth: '', timeline: '' };
  const rows = [...ctx.manifest.get(pageId) ?? []].sort((a, b) => a.seq - b.seq), regions: Record<string, Buffer[]> = { truth: [], timeline: [] };
  for (const row of rows) {
    const key = Buffer.concat([Buffer.from([0x62, 0x01]), Buffer.from(`${row.sourceId}\0`), Buffer.from(row.sha256, 'hex')]);
    const text = [...table.entries(key)][0]?.[1], bytes = text && Buffer.from(parseRecord(text)?.body ?? '', 'hex');
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== row.sha256 || !regions[row.region]) throw new Error(`segment ${row.seq} of the page body is missing or damaged`);
    regions[row.region]!.push(bytes);
  }
  const truth = Buffer.concat(regions.truth!), timeline = Buffer.concat(regions.timeline!), expected = ctx.bodies.get(pageId)?.bytes;
  if ((rows.length === 0 && expected !== 0) || (expected != null && truth.length + timeline.length !== expected)) throw new Error('the page body is incomplete');
  return { truth: truth.toString('utf8'), timeline: timeline.toString('utf8') };
}

/** Letters whose lower case, and white space whose class, differ between the databases a claim hash can come from. */
const FOLDS_DIFFER = /[\x85\u1680\u1C89\u24B6-\u24CF\u2C2F\uA7C0-\uA7F5\uAB6C\uAB6D\uFEFF\u{10570}-\u{10595}\u{10D50}-\u{10D65}\u{16EA0}-\u{16EB8}\u{1DF40}-\u{1DF7E}]/u;
const SPACE = /[\t-\r \u2000-\u2006\u2008-\u200A\u2028\u2029\u205F\u3000]+/g;
const PUNCTUATION = /[!"$%&'()*,\-/:;<=>?@[\\\]^_`{|}~\u2018\u2019\u201A\u201C\u201D\u201E\u00AB\u00BB\u2039\u203A\u2013\u2014\u2015\u2026\u00B7\u2022\u00A1\u00BF]/g;
const trimSpaces = (text: string): string => text.replace(/^ +| +$/g, '');
/** The two hashes the engine's withdrawal ledger used for a claim (its trust/fingerprint.rs), the current one first. */
export function claimHashes(claim: string): string[] {
  const lower = (text: string): string => [...text].map(c => String.fromCodePoint(c.toLowerCase().codePointAt(0)!)).join('');
  const current = trimSpaces(lower(claim).replace(PUNCTUATION, ' ').replace(SPACE, ' ').replace(/\.(?=[. ]|$)/g, ' ').replace(/ +/g, ' ')), first = lower(trimSpaces(claim)).replace(SPACE, ' ');
  return [current, first].map(text => createHash('sha256').update(text).digest('hex'));
}

/** Whether a fact is in one of the ledgers, by the engine's rules: for everyone, for who it is about, or, when that name has no page, for any name. A withdrawal, but not a purge, also goes by the memory page the fact is on. */
function isWithdrawn(ctx: Context, fact: Record<string, any>): boolean {
  const source = fact.source_id, holder = fact.source_markdown_slug ?? '', entity = fact.entity_slug ?? null;
  const page = ctx.pageIds.get(`${source}\0${entity}`), nameOnly = entity !== null && !entity.includes('/') && (page === undefined || ctx.deletedPages.has(page));
  const covers = ({ subject, purge }: { subject: string; purge: boolean }): boolean => purge ? subject === '*' || subject === entity || nameOnly : holder.startsWith(MEMBER_PAGE_PREFIX) ? subject === holder
    : subject === '*' || subject === entity || (holder === SCOPE_PAGE_SLUG && subject === holder) || (nameOnly && !subject.startsWith(MEMBER_PAGE_PREFIX) && subject !== SCOPE_PAGE_SLUG);
  return claimHashes(String(fact.fact)).some(hash => ctx.withdrawals.get(`${source}\0${fact.visibility}\0${hash}`)?.some(covers));
}

/** What the brain itself says of a fact, in its record or the withdrawal ledger, by the engine's rules (its facts.rs). `unknown`: nothing says it ended, and this script does not work out more. */
function factStatus(fact: Record<string, any>, ctx: Context, now: number): Status {
  if (fact.expired_at_us != null || fact.superseded_by != null) return { status: 'withdrawn_or_expired', status_reason: 'withdrawn or replaced' };
  if (fact.valid_until_us != null && fact.valid_until_us <= now * 1000) return { status: 'withdrawn_or_expired', status_reason: 'past its end date' };
  if (ctx.withdrawnFrom.has(`${fact.source_id}\0${fact.visibility}`) && FOLDS_DIFFER.test(fact.fact)) return { status: 'unknown', status_reason: 'its text has letters this script cannot compare with the withdrawal list' };
  return isWithdrawn(ctx, fact) ? { status: 'withdrawn_or_expired', status_reason: 'withdrawn' } : { status: 'unknown' };
}
interface Status { status: string; status_reason?: string }

/** Why the engine did not show a page that was not deleted, or null. Other pages it kept from some readers only, and every exported page is private. */
const hiddenReason = (page: Record<string, any>, ctx: Context): string | null =>
  ctx.heldByPurge.has(`pages\0${page.id}`) ? 'held after a purge of something it was made from' : ctx.archivedSources.has(page.source_id) ? 'its source was archived' : null;

/** Types whose record names its page only in the key: 8 bytes after the type. */
const PAGE_KEYED = new Set(['page_body_derivations', 'page_body_state', 'page_embedding_budget', 'contextual_retrieval_state', 'salience', 'page_extraction', 'page_extraction_state', 'guest_marks', 'guest_promotions', 'page_label_guards']);

/** Facts about a record that live in other records, or that a reader of the JSON should not have to work out. */
function labelsOf(kind: string, key: Buffer, record: Record<string, any>, ctx: Context, now: number): Record<string, unknown> {
  const labels: Record<string, unknown> = {};
  const held = ctx.heldByPurge.has(`${kind}\0${record.id}`), hidden = kind === 'pages' && record.deleted_at_us == null ? hiddenReason(record, ctx) : null;
  if (kind === 'pages') Object.assign(labels, hidden ? { status: 'hidden', status_reason: hidden } : { status: record.deleted_at_us == null ? 'live' : 'deleted' });
  if (kind === 'facts') Object.assign(labels, held ? { status: 'withdrawn_or_expired', status_reason: 'held after a purge' } : factStatus(record, ctx, now));
  if (kind === 'takes') labels.status = held || record.active === false || record.superseded_by != null ? 'inactive' : 'unknown';
  const pageAt = TYPES.has(key.toString('hex', 0, 1)) ? 1 : 2, keyed: Record<string, unknown> = PAGE_KEYED.has(kind) && key.length >= pageAt + 8 ? { page_id: Number(key.readBigUInt64BE(pageAt)) } : {};
  for (const [field, id] of Object.entries({ ...keyed, ...record })) {
    const page = /^(?:(.+)_)?page_id$|^pageId$/.exec(field);
    if (typeof id !== 'number' || !page) continue;
    labels[`${page[1] ?? 'page'}_slug`] = ctx.slugs.get(id)?.slug ?? null;
    if (ctx.deletedPages.has(id)) labels[`${page[1] ?? 'page'}_deleted`] = true;
  }
  return labels;
}

/** Any spelling of a line that opens or closes a table of facts or takes, and such a line with nothing else on it. */
const TABLE_MARK = /gbrain:(facts|takes):/, LONE_MARK = /^\s*<!-+\s*gbrain:(facts|takes):(begin|end)\s*-+>\s*$/;
/**
 * A page's text, or its timeline, without its tables of facts and takes, and how many rows that left out. A table goes from its first
 * line to its end line. When those lines do not pair up, so that a row could be left behind, everything goes from the first one to the
 * last, from the start when a table opened before this text (`open`), and to the end when a kind of table is still open there: only
 * its own end line, with nothing else on it, closes it.
 */
function withoutTables(text: string, open: ReadonlySet<string> = new Set()): { left: string; rows: number; open: Set<string> } {
  const lines = text.split('\n'), marks = lines.flatMap((line, at) => TABLE_MARK.test(line) ? [at] : []), lone = marks.map(at => LONE_MARK.exec(lines[at]!)), still = new Set(open);
  for (const [i, at] of marks.entries()) {
    const line = lines[at]!;
    if (lone[i]?.[2] === 'end') still.delete(lone[i]![1]!);
    else for (const kind of ['facts', 'takes']) { const last = line.lastIndexOf(`gbrain:${kind}:`); if (last >= 0 && !line.startsWith('end', last + `gbrain:${kind}:`.length)) still.add(kind); }
  }
  const isRow = (line = ''): boolean => line.trim().startsWith('|'), isRule = (line = ''): boolean => /^\|[\s:|-]*-[\s:|-]*$/.test(line.trim());
  const isHeader = (at: number): boolean => /^\|\s*#\s*\|/.test(lines[at]!.trim()) || (isRule(lines[at + 1]) && !isRow(lines[at - 1]));
  const paired = open.size === 0 && still.size === 0 && lone.length % 2 === 0 && lone.every((mark, i) => i % 2 ? mark?.[2] === 'end' && mark[1] === lone[i - 1]?.[1] : mark?.[2] === 'begin');
  const first = lines[marks[0] ?? 0]!, from = open.size > 0 || (first.includes(':end') && !first.includes(':begin')) ? 0 : marks[0] ?? 0;
  const to = marks.length === 0 ? (open.size > 0 ? lines.findLastIndex(isRow) : -1) : still.size > 0 ? lines.length - 1 : marks.at(-1)!;
  const goes = (at: number): boolean => paired ? marks.some((begin, i) => i % 2 === 0 && at >= begin && at <= marks[i + 1]!) : at >= from && at <= to;
  return { left: lines.filter((_, at) => !goes(at)).join('\n'), rows: lines.filter((line, at) => goes(at) && isRow(line) && !isRule(line) && !isHeader(at)).length, open: still };
}

/** A number as its digits and the place of the last one, so that `2.50` is `2.5` and `1e3` is `1000`. */
function decimal(number: string): string {
  const [, sign = '', whole = number, part = '', exponent = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(number) ?? [];
  const digits = (whole + part).replace(/^0+/, ''), kept = digits.replace(/0+$/, '');
  return kept && `${sign}${kept}e${Number(exponent) - part.length + digits.length - kept.length}`;
}

/** A page's frontmatter, with each number JavaScript would change as text: `9007199254740993` is an account, not a quantity. */
function exactFrontmatter(value: Buffer): unknown {
  const reviver = function (this: unknown, _: string, held: unknown, context?: { source?: string }): unknown {
    return typeof held === 'number' && context?.source !== undefined && decimal(context.source) !== decimal(String(held)) ? context.source : held;
  };
  return (JSON.parse(value.toString('utf8'), reviver) as Record<string, unknown>).frontmatter;
}

/** Writes all of `data`: one write call may take only part of it, on a full disk without an error. */
function writeAll(fd: number, data: Buffer): void {
  for (let at = 0; at < data.length;) {
    const written = writeSync(fd, data, at, data.length - at);
    if (written <= 0) throw new RecoverError('write_failed', 'The disk stopped accepting data.');
    at += written;
  }
}
/** The size and SHA-256 of a file of any size. */
function digestFile(file: string): { size: number; sha256: string } {
  const hash = createHash('sha256'), chunk = Buffer.alloc(1 << 20), fd = openSync(file, 'r');
  try {
    let size = 0;
    for (let read = readSync(fd, chunk); read > 0; read = readSync(fd, chunk)) { hash.update(chunk.subarray(0, read)); size += read; }
    return { size, sha256: hash.digest('hex') };
  } finally { closeSync(fd); }
}

/** Whether `gbrain import` saves the file under `slug`: its folder walk, its path and text checks, and the slug it derives. */
function importsAs(path: string, text: string, slug: string): boolean {
  if (!isSyncable(path) || path.split('/').length > resolveMaxWalkDepth() || !isOpPageSlug(slug) || normalizeSlug(slug) !== slug || isReservedSkillBundlePath(slug) || text.includes('\0')) return false;
  try { return managedImportContent(path, Buffer.from(text)).slug === slug; } catch (e) { if (e instanceof OperationError) return false; throw e; }
}

class Output {
  private files = new Map<string, number>();
  private identities = new Set<string>();
  constructor(readonly root: string) {}
  line(kind: string, text: string): void {
    let fd = this.files.get(kind);
    if (fd === undefined) this.files.set(kind, fd = openSync(join(this.root, 'records', `${kind}.jsonl`), 'wx', 0o600));
    writeAll(fd, Buffer.from(`${text}\n`));
  }
  /**
   * One Markdown file, at the path `gbrain import` turns back into the page's slug. A page import would skip or save under
   * another slug, by its own checks, goes to `_by-id/<source>/`, with its slug in the frontmatter. So does one whose file name
   * is taken or not allowed on some platform, and one import would take for a copy of an earlier page. Writes nothing: the
   * function it returns does, and gives the path of a page that went to `_by-id/`.
   */
  page(folder: string, record: Record<string, any>, render: (overrides: Record<string, unknown>) => string): () => string | null {
    const source = isValidSourceId(record.source_id) ? record.source_id : '_other', path = `${record.slug}.md`, text = render({}), named = render({ slug: record.slug });
    const own = source !== '_other' && importsAs(path, text, record.slug) && slugPortabilityProblem(record.slug) === null && !/:|\.\//.test(path) && !this.isCopy(folder, source, path, text);
    return () => {
      // Also for a source that has only pages in _by-id/: it is registered with this folder.
      if (source !== '_other') mkdirSync(join(this.root, folder, source), { recursive: true, mode: 0o700 });
      if (own) try { this.write(join(this.root, folder, source, ...path.split('/')), text); return null; } catch (e) { if (!['EEXIST', 'ENOTDIR', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e; }
      const file = `${folder}/_by-id/${source}/${Number(record.id)}.md`;
      this.write(join(this.root, file), named);
      return file;
    };
  }
  /** Import skips a page with the `id:` line, title and text of another page of its source (src/core/import-identity.ts). */
  private isCopy(folder: string, source: string, path: string, text: string): boolean {
    const page = parseMarkdown(text, path), identity = JSON.stringify([folder.includes('deleted'), source, page.frontmatter.id, page.title, page.compiled_truth, page.timeline]);
    if (typeof page.frontmatter.id !== 'string' || !page.frontmatter.id) return false;
    return this.identities.has(identity) || !this.identities.add(identity);
  }
  private write(file: string, text: string): void {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const fd = openSync(file, 'wx', 0o600);
    try { writeAll(fd, Buffer.from(text)); } finally { closeSync(fd); }
  }
  close(): void { for (const fd of this.files.values()) closeSync(fd); }
}

/** Writes every record of `table` into the existing folder `root` and adds what it did to `summary`. */
export function exportRecords(table: RedbTable, root: string, summary: RecoverSummary): void {
  mkdirSync(join(root, 'records'), { mode: 0o700 });
  const out = new Output(root);
  try { writeRecords(table, out, summary); } finally { out.close(); }
}

function writeRecords(table: RedbTable, out: Output, summary: RecoverSummary): void {
  const ctx = readContext(table, summary), now = Date.now();
  if (table.newestCommitError) summary.unreadable.push({ kind: 'newest save', key_hex: '', reason: `${table.newestCommitError}. This export is the state one save earlier.` });
  if (summary.backup_made_at !== null) summary.check_first.push(`This is a backup from ${summary.backup_made_at}.`);
  if (table.newestCommitError) summary.check_first.push('The newest save of this brain is damaged, so this is the brain as it was one save earlier.');
  if (summary.shadow_copy) summary.check_first.push('This is a copy that shadow mode kept of a Postgres or PGLite brain, and it can be older than that brain. If you still have that brain, use it and import nothing from here.');
  const count = (into: Record<string, number>, name: string): void => { into[name] = (into[name] ?? 0) + 1; };
  const unreadable = (kind: string, key: Buffer, reason: string, value: Buffer): void => {
    summary.unreadable.push({ kind, key_hex: key.toString('hex'), reason });
    out.line('unreadable', JSON.stringify({ kind, key_hex: key.toString('hex'), reason, value_base64: value.toString('base64') }));
  };
  for (const [key, value] of table.entries()) {
    summary.records++;
    const key_hex = key.toString('hex'), known = typeOf(key), record = parseRecord(value);
    // Format 7 kept this secret among the access member links.
    const kind = known === 'access_member_links' && record && 'token_secret' in record ? 'shared_skill_token_secret' : known === 'store_metadata' && !/^[^\x00-\x1f]*$/.test(asText(value) ?? '\0') ? null : known;
    if (kind === undefined) { unreadable('unknown', key, 'this script does not know this record type', value); continue; }
    if (kind === null) { out.line('index-entries', JSON.stringify({ key_hex, value_base64: value.toString('base64') })); summary.index_entries++; continue; }
    const parts = keyParts(key), labels = labelsOf(kind, key, record ?? {}, ctx, now), credential = CREDENTIAL_TYPES.has(kind);
    let text = kind === 'config' || kind === 'store_metadata' ? plainText(value) : value.length === 0 ? 'null' : isJson(value) && !value.includes(10) ? value.toString('utf8') : null;
    if (text === null) { unreadable(kind, key, 'the record is not in the form this script knows', value); continue; }
    if (credential) { text = text.replace(SECRET_FIELDS, `"$1":"${OMITTED}"`); count(summary.secrets_omitted, kind); }
    // The record's own text is copied as stored: parsing and printing it again would round large numbers.
    out.line(kind, `${JSON.stringify({ kind, key_hex: SECRET_KEYS.has(kind) ? OMITTED : key_hex, ...(parts && !SECRET_KEYS.has(kind) ? { key_parts: parts } : {}), ...labels }).slice(0, -1)},"record":${text}}`);
    count(summary.exported, kind);
    if (kind === 'pages' && record) exportPage(table, ctx, out, summary, [key, value], record);
  }
  const accounted = Object.values(summary.exported).reduce((a, b) => a + b, summary.index_entries + summary.unreadable.filter(u => u.kind !== 'page body' && u.kind !== 'newest save').length);
  if (summary.records !== table.length || accounted !== summary.records) throw new RecoverError('count_mismatch', `The store holds ${table.length} records and ${accounted} were accounted for. Nothing was exported.`);
  summary.complete = summary.unreadable.length === 0;
}

/** A page that cannot be read or put together is named as unreadable. A file that cannot be written stops the export, so no part of a page is ever left as if it were all of it. */
function exportPage(table: RedbTable, ctx: Context, out: Output, summary: RecoverSummary, [key, value]: [Buffer, Buffer], record: Record<string, any>): void {
  const deleted = record.deleted_at_us != null, hidden = deleted ? null : hiddenReason(record, ctx), { id, source_id, slug } = record;
  let write: () => string | null, stored: { truth: string; timeline: string } | null = null, rows = 0, divided: boolean;
  try {
    const body = bodyOf(table, ctx, record), truth = withoutTables(body.truth), timeline = withoutTables(body.timeline, truth.open);
    const { visibility: _, ...frontmatter } = (exactFrontmatter(value) ?? {}) as Record<string, unknown>;
    const page = { ...record, frontmatter, compiled_truth: truth.left, timeline: timeline.left } as unknown as Page;
    if (page.compiled_truth !== body.truth || page.timeline !== body.timeline) {
      stored = body;
      rows = truth.rows + timeline.rows;
      page.compiled_truth = `> The facts and takes in the tables of this page (${rows} rows) were not imported from the old brain, because some may have been withdrawn or replaced. They and the whole text of the page as it was stored are in the file pages-with-tables.jsonl of the export, on the line with "id":${id}. Save one again only after the owner has confirmed it.\n\n${page.compiled_truth}`;
    }
    divided = parseMarkdown(serializePageToMarkdown(page, []), 'page.md').compiled_truth.trim() !== page.compiled_truth.trim();
    // `visibility` comes last: the end of the last value is trimmed.
    write = out.page(deleted ? 'deleted-pages' : hidden ? 'hidden-pages' : livePages(summary), record, overrides => serializePageToMarkdown(page, record.tags ?? [], { frontmatterOverrides: { ...overrides, visibility: 'private' } }));
  } catch (e) { summary.unreadable.push({ kind: 'page body', key_hex: key.toString('hex'), reason: `${slug}: ${(e as Error).message}` }); return; }
  const file = write();
  if (file) summary.pages_by_id.push({ id, source_id, slug, file });
  if (divided) summary.text_read_as_timeline.push({ id, source_id, slug });
  if (stored) {
    out.line('../pages-with-tables', JSON.stringify({ id, source_id, slug, compiled_truth: stored.truth, timeline: stored.timeline }));
    summary.tables_left_out.push({ id, source_id, slug, rows });
    summary.tables_left_out_total.pages++;
    summary.tables_left_out_total.rows += rows;
  }
  if (hidden) summary.hidden_pages.push({ id, source_id, slug, reason: hidden });
  summary.pages[deleted ? 'deleted' : hidden ? 'hidden' : 'live']++;
}

/** The folder of the live pages. When the export may be an older state, it has a name the import commands of the guide do not use, so that somebody looks first. */
const livePages = (s: RecoverSummary): string => s.check_first.length === 0 ? 'pages' : 'pages-to-check';
const checkFirst = (s: RecoverSummary): string => `${s.check_first.join(' ')} A page that was deleted or purged after that is still here, and a fact withdrawn after that is not marked. So the live pages are in pages-to-check/. Take out what had been removed before you import any: ${DOCS}#look-first-pages-to-check`;

const README = (s: RecoverSummary): string => `This folder holds everything that could be read from a brain of the retired first Rust engine (brain ${s.brain_id}, store format ${s.format_version}).
${s.check_first.length === 0 ? '' : `${checkFirst(s)}\n`}It is private: it holds the full text of the brain and its settings. The script does not say who could read what in the old brain, so treat all of it as yours alone.

${`${livePages(s)}/<source>/`.padEnd(28)}live pages as Markdown. Import them into a new, empty brain, never into one you use: a page with the same name would be replaced.
                            The guide has the commands that make one: ${DOCS}#what-you-get
                            Register each source other than default first. Each page is marked visibility: private.
                            After the import your agent finds none of them, and the brain looks empty to it, until you name yourself as its owner:
                            ${AGENT}
pages-with-tables.jsonl     the text, as it was stored, of each page that had a table of facts or takes${s.tables_left_out.length ? ` (${s.tables_left_out_total.pages} pages with ${s.tables_left_out_total.rows} rows here)` : ' (none here)'}. The tables are not in the Markdown, because an import would make every row current again.
                            Each of those pages says so at the top of its text. Save a fact or take again only after the owner has confirmed that one. Never save them all at once.
deleted-pages/<source>/     pages that were deleted. Do not import them unless you want them back.
hidden-pages/<source>/      pages the old brain no longer showed: their source was archived, or a purge held them back. manifest.json says which, under hidden_pages. Do not import them unless you want them back.
.../_by-id/<source>/        pages gbrain import cannot take under their own name${s.pages_by_id.length ? ` (${s.pages_by_id.length} here, listed in manifest.json under pages_by_id)` : ' (none here)'}. Save each one with: gbrain put '<slug>' --source <source> < <file>
records/<type>.jsonl        every record as JSON, one per line, pages included, with every field and id the engine stored. gbrain cannot import these files.
records/index-entries.jsonl lookup entries, counters and vectors, which repeat the records or are computed from them.
backup-files/               only for a backup: the other files it held, such as the notes folder. They are not marked private, and what was removed after the backup is still in them.
manifest.json               the layout version, the record counts, what was left out or unreadable, and the size and SHA-256 of every file.

Times ending in _us are microseconds since 1970; -9223372036854775808 means no date was known. The status of a fact or a take says what the brain itself recorded: withdrawn_or_expired, inactive, or unknown when nothing says it ended. Unknown does not mean it is still true.
More: ${DOCS} in the gbrain repository.
`;

/** The brain folder inside a gbrain-rust backup, unpacked under `partial`. The backup's other files stay in backup-files/. */
function unpackBackup(archive: string, partial: string): { folder: string; made: string } {
  const { kind, created_at: made } = readBackupManifest(archive);
  if (kind !== 'gbrain-rust') throw new RecoverError('not_a_rust_backup', `This is a ${kind} backup, not one of a Rust brain. Restore it with gbrain backup restore.`);
  const files = join(partial, 'backup-files'), store = join(partial, 'backup-store');
  readBackupArchive(archive, files);
  renameSync(join(files, 'store'), store);
  return { folder: store, made: typeof made === 'string' ? made : 'an unknown date' };
}

/**
 * The format of the brain in the record file. The record file says it itself; FORMAT beside it can be a step ahead of or behind it, or
 * name the id the brain had before it was restored, but never another brain.
 */
export function storedFormat(table: RedbTable, file: StoreFormat): StoreFormat {
  const stored = metadata(table, 'format').map(([, value]) => parseRecord(value))[0];
  if (!stored) throw new RecoverError('corrupt', 'The record file does not say which brain it holds.');
  if (stored.brain_id !== file.brain_id && stored.rotated_from !== file.brain_id) throw new RecoverError('mixed_brains', `The FORMAT file is of brain ${file.brain_id}, but records.redb is of brain ${stored.brain_id}. Put the two files of one brain in one folder.`);
  return { ...file, format_version: knownFormat(stored.format_version), brain_id: stored.brain_id };
}
function knownFormat(version: number): number {
  if (!READ_FORMATS.includes(version)) throw new RecoverError('unknown_format', `This brain has store format ${version}. This script reads ${READ_FORMATS.join(', ')}, the formats released brains have.`);
  return version;
}

/** Exports the brain folder or gbrain-rust backup archive `from` into the new folder `to`. Throws RecoverError, and leaves no output, when nothing can be read. */
export async function recoverRustBrain(from: string, to: string): Promise<RecoverSummary> {
  const target = resolve(to), partial = `${target}.partial`, isArchive = existsSync(from) && statSync(from).isFile() && isBackupArchiveFile(resolve(from));
  const taken = (path: string): RecoverError => new RecoverError('output_exists', `${path} already exists. Name a new folder.`);
  if (existsSync(target)) throw taken(target);
  mkdirSync(dirname(target), { recursive: true });
  // Made here and only here, so a second run with the same output folder stops instead of sharing or removing it.
  try { mkdirSync(partial, { mode: 0o700 }); } catch (e) { throw (e as NodeJS.ErrnoException).code === 'EEXIST' ? taken(partial) : e; }
  try {
    chmodSync(partial, 0o700);
    await protectNewBackupPath(partial, 'directory');
    const backup = isArchive ? unpackBackup(resolve(from), partial) : null, folder = backup?.folder ?? from, store = join(folder, 'records.redb');
    if (!existsSync(store) || !existsSync(join(folder, 'FORMAT'))) throw new RecoverError('not_a_store', existsSync(store) ? `The file FORMAT is missing from ${folder}, next to records.redb. gbrain v0.60.881.0 writes it again when it opens the brain.` : `${from} is neither a Rust brain folder, which holds the files FORMAT and records.redb and is usually .gbrain/brain.rust, nor a gbrain-rust backup archive.`);
    const format = parseRecord(readFileSync(join(folder, 'FORMAT')));
    if (!Number.isInteger(format?.format_version)) throw new RecoverError('bad_format_file', 'The FORMAT file cannot be read.');
    knownFormat(format!.format_version);
    const copy = join(partial, 'records.redb.copy'), before = statSync(store);
    copyFileSync(store, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    chmodSync(copy, 0o600);
    const after = statSync(store);
    if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw new RecoverError('store_in_use', 'The brain changed while it was copied. Stop every gbrain process that uses it, then run this again.');
    const original = digestFile(copy), table = openRedbTable(copy, 'kv');
    let summary: RecoverSummary;
    try {
      summary = { ...newSummary(storedFormat(table, format as StoreFormat)), backup_made_at: backup?.made ?? null };
      exportRecords(table, partial, summary);
    } finally { table.close(); }
    rmSync(copy);
    rmSync(join(partial, 'backup-store'), { recursive: true, force: true });
    writeFileSync(join(partial, 'README.txt'), README(summary), { mode: 0o600 });
    const files = (readdirSync(partial, { recursive: true }) as string[]).filter(path => statSync(join(partial, path)).isFile()).map(path => path.split(sep).join('/')).sort().map(path => ({ path, ...digestFile(join(partial, path)) }));
    writeFileSync(join(partial, 'manifest.json'), JSON.stringify({ ...summary, source: { kind: isArchive ? 'gbrain-rust backup' : 'brain folder', 'records.redb': original }, files }, null, 2) + '\n', { mode: 0o600 });
    renameSync(partial, target);
    return summary;
  } catch (e) { rmSync(partial, { recursive: true, force: true }); throw e; }
}

async function main(argv: string[]): Promise<number> {
  const at = argv.indexOf('--to'), to = at >= 0 ? argv[at + 1] : undefined, rest = argv.filter((_, i) => at < 0 || (i !== at && i !== at + 1));
  if (rest.length !== 1 || !to || rest[0]!.startsWith('-')) { console.error(`usage: bun scripts/recover-rust-brain.ts <brain.rust folder or gbrain-rust backup> --to <new folder>\nGuide: ${DOCS}`); return 2; }
  try {
    const s = await recoverRustBrain(rest[0]!, to);
    console.log(JSON.stringify({ output: resolve(to), ...s, unreadable: s.unreadable.length }, null, 2));
    if (s.pages_by_id.length > 0) console.error(`${s.pages_by_id.length} page(s) are in _by-id/, because gbrain import would skip them or save them under another name. manifest.json lists them under pages_by_id. How to save them: ${DOCS}`);
    if (s.tables_left_out_total.pages > 0) console.error(`${s.tables_left_out_total.pages} page(s) had tables of facts or takes, ${s.tables_left_out_total.rows} row(s) in all, which are not in the Markdown and will not be imported. How to save them again: ${DOCS}#facts-and-takes`);
    if (s.check_first.length > 0) console.error(checkFirst(s));
    if (s.pages.hidden > 0) console.error(`${s.pages.hidden} page(s) are in hidden-pages/, because the old brain no longer showed them. manifest.json says why, under hidden_pages. Do not import them unless you want them back.`);
    if (s.unreadable.length > 0) console.error(`${s.unreadable.length} record(s) could not be read. Everything else was exported. They are listed in ${join(resolve(to), 'manifest.json')}; keep the old brain folder.`);
    console.error(`Every page is marked private. After an import your agent finds none of them, and the brain looks empty to it, until you name yourself as its owner: ${AGENT}`);
    return s.unreadable.length === 0 ? 0 : 4;
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (!(e instanceof Error) || typeof code !== 'string') throw e;
    console.error(`${code}: ${e.message} Nothing was exported. The old brain was not changed. Guide: ${DOCS}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
