#!/usr/bin/env bun
/**
 * Exports everything readable in a brain of the retired first Rust engine: every record as JSON, and pages as Markdown too.
 *
 *   bun scripts/recover-rust-brain.ts <brain.rust folder or gbrain-rust backup> --to <new folder>
 *
 * It needs no engine and no download, and works on every platform Bun runs on. It copies the record file, reads the copy
 * read-only (scripts/lib/redb-reader.ts checks every page's checksum) and never opens the original for writing. Every
 * record is exported with every field it has, except that login secrets are blanked; a record it cannot read is named, the
 * manifest says the export is not complete, and the exit code is 4. Guide: docs/guides/recover-old-rust-brain.md.
 *
 * Exit: 0 complete, 1 nothing exported (the reason is on stderr), 2 usage, 4 exported but some records could not be read.
 */
import { chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import type { Page } from '../src/core/types.ts';
import { normalizeSlug } from '../src/core/utils.ts';
import { isOwnerOnlySourceConfig } from '../src/core/access/owner-only.ts';
import { MEMBER_PAGE_PREFIX, SCOPE_PAGE_SLUG } from '../src/core/access/principals.ts';
import { isDerivationPrivate } from '../src/core/search/private-visibility.ts';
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
export const TYPES = new Map<string, string | null>();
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
  /** The store does not say reliably which records are owner-only (every shadow copy, and a brain with a global mark), so every record is labelled owner-only. */
  owner_only_unknown: boolean;
  records: number;
  /** `unproven` counts the pages of both owner-only folders that are there only because nothing in the brain proves them public. */
  pages: { live: number; owner_only: number; deleted: number; deleted_owner_only: number; unproven: number };
  /** Pages `gbrain import` would skip or save under another slug, so they are in `_by-id/` and have to be saved by hand. */
  pages_by_id: Array<{ id: number; source_id: string; slug: string; file: string }>;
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
  export_version: EXPORT_VERSION, complete: false, format_version: format.format_version, schema_version: format.schema_version, brain_id: format.brain_id, shadow_copy: false, owner_only_unknown: false, records: 0,
  pages: { live: 0, owner_only: 0, deleted: 0, deleted_owner_only: 0, unproven: 0 }, pages_by_id: [], exported: {}, index_entries: 0, secrets_omitted: {}, unreadable: [],
});

interface Body { generation: number; bytes: number | null }
interface ManifestRow { pageId: number; genFrom: number; genTo: number | null; seq: number; region: string; sourceId: string; sha256: string; stagingId: string | null }
/** Who may read a row: `public` only when the brain proves it, `private` when something in it says so, else `unknown`. */
type Access = 'public' | 'private' | 'unknown';
/** Everything a row depends on, itself included, taken together. `sound`: each row it depends on is in the brain, and none was deleted, withdrawn, set aside or queued. */
interface Verdict { access: Access; sound: boolean }
/** What the export of one record needs from other records, read in a first pass. A row is named `<table>/<id>`. */
interface Context {
  slugs: Map<number, { source_id: string; slug: string }>;
  /** Page id by `<source> NUL <slug>`, of every page that has a record. */
  pageIds: Map<string, number>;
  deletedPages: Set<number>;
  /** Pages the engine had set aside, and rows it had queued to be worked out again. */
  quarantinedPages: Set<number>;
  rederive: Set<string>;
  /** The withdrawal ledger: the subjects withdrawn, by `<source> NUL <visibility> NUL <claim hash>`, and every `<source> NUL <visibility>` in it. */
  withdrawals: Map<string, string[]>;
  withdrawnFrom: Set<string>;
  /** The new names of a renamed or aliased page, by `<source> NUL <old slug>`. */
  renamedTo: Map<string, string[]>;
  /** Every source, page, fact, take and timeline entry that has a record, by what it says about itself alone. */
  rows: Map<string, Access>;
  /** The rows each row depends on. One that is not in `rows` is gone. */
  inputs: Map<string, string[]>;
  /** Rows that were deleted, withdrawn, replaced, set aside or queued. */
  stale: Set<string>;
  marked: Set<string>;
  /** The brain does not say which records are owner-only, so every one is labelled so. */
  allOwnerOnly: boolean;
  /** A record that could say who may read another one cannot be read, so nothing is proved public. */
  unproven: boolean;
  verdicts: Map<string, Verdict>;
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

const stricter = (a: Access, b: Access): Access => a === 'private' || b === 'private' ? 'private' : a === 'unknown' || b === 'unknown' ? 'unknown' : 'public';
const pageRow = (ctx: Context, source: string, slug: string): string => `pages/${ctx.pageIds.get(`${source}\0${slug}`) ?? `${source}:${slug}`}`;
/** The row an id in the lineage names. A page is named by its number, which the engine took with leading zeroes, or by `<source>:<slug>`. */
function rowNamed(ctx: Context, table: string, id: string): string {
  if (/^\d{1,18}$/.test(id)) return `${table}/${BigInt(id)}`;
  const colon = id.indexOf(':');
  return table === 'pages' && colon > 0 ? pageRow(ctx, id.slice(0, colon), id.slice(colon + 1)) : `${table}/${id}`;
}
/** The rows a page name stands for: the pages it was renamed to, and the page that holds the name now. */
function rowsAt(ctx: Context, source: string, slug: string): string[] {
  const renamed = ctx.renamedTo.get(`${source}\0${slug}`) ?? [];
  return [...renamed, ...(renamed.length === 0 || ctx.pageIds.has(`${source}\0${slug}`) ? [slug] : [])].map(name => pageRow(ctx, source, name));
}

/** The names a page's frontmatter gives for what it was made from; null when a field has a form this script does not know. */
function declaredOrigins(frontmatter: Record<string, any>): string[] | null {
  const event = frontmatter.event?.depth, named = [frontmatter.derived_from, frontmatter.source_slug, event].filter(value => value != null).flat();
  if (named.some(name => typeof name !== 'string' || !name) || (event == null && String(frontmatter.captured_via).startsWith('life-chronicle:'))) return null;
  return named.map(name => name.replace(/\.md$/, ''));
}

/**
 * Who may read each page, fact, take and timeline entry, and what each depends on. A row counts as public only when the brain
 * proves it: the row, its source and everything it was made from are there, and none of them is private. The engine hid less
 * (its owner_only.rs and facts/privacy.rs): it took a name it could not find for no reason to hide a row.
 */
function readAccess(table: RedbTable, ctx: Context, pages: Array<{ key: string; page: Record<string, any> }>): void {
  const each = (prefix: number[], read: (record: Record<string, any>, key: Buffer) => void): void => { for (const [key, value] of table.entries(Buffer.from(prefix))) { const record = parseRecord(value); if (record) read(record, key); else ctx.unproven = true; } };
  const isWord = (value: unknown): value is string => typeof value === 'string' && value !== '';
  const row = (name: string, access: Access, source: unknown, inputs: string[]): void => {
    ctx.rows.set(name, stricter(access, ctx.rows.get(name) ?? 'public'));
    for (const input of [`sources/${source}`, ...inputs]) addTo(ctx.inputs, name, input);
  };
  const tighten = (name: string, access: Access): void => { const own = ctx.rows.get(name); if (own) ctx.rows.set(name, stricter(access, own)); };
  const bySettings = (config: any): Access => isOwnerOnlySourceConfig(config) ? 'private' : config !== null && typeof config === 'object' && !config.guest ? 'public' : 'unknown';
  each([0x53], (s, key) => { ctx.rows.set(`sources/${key.toString('utf8', 1)}`, bySettings(s.config)); });
  // Source settings a restore kept aside count as well.
  for (const [key, value] of table.entries(Buffer.from('Crestore.'))) if (key.toString().endsWith('.detached_execution')) {
    const kept = parseRecord(value)?.sources;
    if (Array.isArray(kept)) for (const s of kept) tighten(`sources/${s?.id}`, bySettings(s?.config)); else ctx.unproven = true;
  }
  // Notes of guests, and sources with folder rules: who may read those pages is not in the page.
  for (const [key] of table.entries(Buffer.from('0'))) tighten(`sources/${key.toString('utf8', 1)}`, 'unknown');
  for (const [key] of table.entries(Buffer.from('z'))) tighten(`sources/${key.toString('utf8', 2).split('\0')[0]}`, 'unknown');

  for (const { key, page } of pages) {
    const frontmatter = page.frontmatter, known = frontmatter !== null && typeof frontmatter === 'object' && key === `${page.source_id}\0${page.slug}`, origins = known ? declaredOrigins(frontmatter) : null;
    const hidden = known && (isDerivationPrivate(page) || page.slug.startsWith(MEMBER_PAGE_PREFIX));
    row(`pages/${page.id}`, hidden ? 'private' : origins && (frontmatter.visibility ?? 'world') === 'world' && !('quarantine' in frontmatter) ? 'public' : 'unknown', page.source_id, (origins ?? []).flatMap(slug => rowsAt(ctx, page.source_id, slug)));
    if (page.deleted_at_us != null || ctx.quarantinedPages.has(page.id)) ctx.stale.add(`pages/${page.id}`);
  }
  each([0x46, 0x01], f => {
    const holder = f.source_markdown_slug, ofMember = isWord(holder) && holder.startsWith(MEMBER_PAGE_PREFIX), ofScope = holder === SCOPE_PAGE_SLUG;
    const names = [ofMember || ofScope ? null : holder, f.entity_slug, originOf(f)].filter(isWord).flatMap(slug => rowsAt(ctx, f.source_id, slug));
    // With no page to go by, nothing shows that the fact may be read by others.
    row(`facts/${f.id}`, f.visibility === 'private' || ofMember ? 'private' : f.visibility === 'world' && !ofScope && names.length > 0 ? 'public' : 'unknown', f.source_id, names);
    if (f.consolidated_into != null) addTo(ctx.inputs, `takes/${f.consolidated_into}`, `facts/${f.id}`);
    if (ownFactStatus(f, ctx, Date.now()).status !== 'active') ctx.stale.add(`facts/${f.id}`);
  });
  const sourceOfPage = (id: unknown): string | undefined => ctx.slugs.get(id as number)?.source_id;
  // A connection read only the takes of the holders it was allowed, by default those of `world`.
  each([0x41, 0x01], t => { row(`takes/${t.id}`, t.holder === 'world' ? 'public' : 'unknown', sourceOfPage(t.page_id), [`pages/${t.page_id}`]); if (t.active === false) ctx.stale.add(`takes/${t.id}`); });
  each([0x45], e => row(`timeline_entries/${e.id}`, 'public', sourceOfPage(e.page_id), [e.page_id, ...(e.event_page_id == null ? [] : [e.event_page_id])].map(id => `pages/${id}`)));

  each([0x4C], l => { if (l.link_source === 'concept-provenance' && l.link_type === 'synthesized_from') addTo(ctx.inputs, `pages/${l.from_page_id}`, `pages/${l.to_page_id}`); });
  for (const [key] of table.entries(Buffer.from([0x68, 0x0A]))) {
    const [derived, id, input, inputId, more] = key.toString('utf8', 2).split('\0');
    addTo(ctx.inputs, rowNamed(ctx, derived!, id ?? ''), inputId === undefined || more !== undefined ? 'unreadable' : rowNamed(ctx, input!, inputId));
  }
  for (const { page } of pages) if ((page.type === 'atom' || page.type === 'question' || page.frontmatter?.synthesized_by != null) && ctx.inputs.get(`pages/${page.id}`)!.every(input => input.startsWith('sources/'))) tighten(`pages/${page.id}`, 'unknown');
  // A page written from takes, a guest's note, and the page the owner kept it as.
  for (const type of [[0x41, 0x03], [0x7E, 0x67], [0x7E, 0x70]]) for (const [key] of table.entries(Buffer.from(type))) {
    if (key.length >= 10) tighten(`pages/${key.readBigUInt64BE(2)}`, 'unknown');
    const [source, slug] = type[1] === 0x70 ? key.toString('utf8', 10).split('\0') : [];
    if (slug) tighten(pageRow(ctx, source!, slug), 'unknown');
  }
}

/** The verdict on a row: its own and that of everything it depends on, at any depth. */
function verdictOn(ctx: Context, start: string): Verdict {
  const known = ctx.verdicts.get(start);
  if (known) return known;
  let access: Access = ctx.allOwnerOnly ? 'private' : ctx.unproven ? 'unknown' : 'public', sound = true;
  const seen = new Set([start]);
  for (const name of seen) {
    const earlier = ctx.verdicts.get(name);
    access = stricter(access, ctx.marked.has(name) ? 'private' : earlier?.access ?? ctx.rows.get(name) ?? 'unknown');
    sound &&= name === start ? ctx.rows.has(name) : ctx.rows.has(name) && !ctx.stale.has(name) && !ctx.rederive.has(name) && (earlier?.sound ?? true);
    if (!earlier) for (const input of ctx.inputs.get(name) ?? []) seen.add(input);
  }
  const verdict = { access, sound };
  ctx.verdicts.set(start, verdict);
  return verdict;
}

function readContext(table: RedbTable, summary: RecoverSummary): Context {
  summary.shadow_copy = metadata(table, 'shadow_seed').length > 0;
  // A store with a global mark does not say which rows are owner-only, and a shadow copy does not say it reliably (releases up to v0.60.789.0 dropped marks from it).
  const marks = metadata(table, 'owner_only_mark/').map(([key]) => key.slice('owner_only_mark/'.length)).filter(mark => mark !== 'held'), isRowMark = (mark: string): boolean => ROW_TYPES.has(mark.split('/')[0]!);
  summary.owner_only_unknown = summary.shadow_copy || !marks.every(isRowMark);
  const ctx: Context = { slugs: new Map(), pageIds: new Map(), deletedPages: new Set(), quarantinedPages: new Set(), rederive: new Set(), withdrawals: new Map(), withdrawnFrom: new Set(), renamedTo: new Map(),
    rows: new Map(), inputs: new Map(), stale: new Set(), marked: new Set(), allOwnerOnly: summary.owner_only_unknown, unproven: false, verdicts: new Map(), bodies: new Map(), manifest: new Map() };
  for (const [key, value] of table.entries(Buffer.from('I'))) {
    const target = value.toString('utf8'), nul = target.indexOf('\0');
    if (key.length === 9 && nul > 0) ctx.slugs.set(Number(key.readBigUInt64BE(1)), { source_id: target.slice(1, nul), slug: target.slice(nul + 1) });
  }
  const pages: Array<{ key: string; page: Record<string, any> }> = [];
  for (const [key, value] of table.entries(Buffer.from('P'))) {
    const record = parseRecord(value);
    if (!record) { ctx.unproven = true; continue; }
    const { id, source_id, slug, type, frontmatter, deleted_at_us } = record;
    pages.push({ key: key.toString('utf8', 1), page: { id, source_id, slug, type, frontmatter, deleted_at_us } });
    ctx.slugs.set(id, { source_id, slug });
    ctx.pageIds.set(`${source_id}\0${slug}`, id);
    if (deleted_at_us != null) ctx.deletedPages.add(id);
    if (frontmatter && 'quarantine' in frontmatter) ctx.quarantinedPages.add(id);
  }
  for (const mark of marks) if (isRowMark(mark)) ctx.marked.add(rowNamed(ctx, mark.slice(0, mark.indexOf('/')), mark.slice(mark.indexOf('/') + 1)));
  for (const [key] of table.entries(Buffer.from([0x68, 0x0C]))) { const [name, id] = key.toString('utf8', 2).split('\0'); ctx.rederive.add(rowNamed(ctx, name!, id ?? '')); }
  for (const [key] of table.entries(Buffer.from([0x74, 0x01]))) {
    const [source, visibility, subject, hash] = key.toString('utf8', 2).split('\0') as [string, string, string, string];
    addTo(ctx.withdrawals, `${source}\0${visibility}\0${hash}`, subject);
    ctx.withdrawnFrom.add(`${source}\0${visibility}`);
  }
  for (const [key, value] of table.entries(Buffer.from([0x6B, 0x01]))) { const [source, alias] = key.toString('utf8', 2).split('\0'), to = parseRecord(value)?.canonical_slug; if (to) addTo(ctx.renamedTo, `${source}\0${alias}`, to); }
  for (const [key] of table.entries(Buffer.from([0x6B, 0x06]))) { const [source, old, to] = key.toString('utf8', 2).split('\0'); addTo(ctx.renamedTo, `${source}\0${old}`, to!); }
  readAccess(table, ctx, pages);
  for (const [key, value] of table.entries(Buffer.from([0x62, 0x05]))) {
    const state = parseRecord(value);
    if (state?.body_storage === 'segmented') ctx.bodies.set(Number(key.readBigUInt64BE(2)), { generation: state.body_generation, bytes: state.body_bytes ?? null });
  }
  if (ctx.bodies.size > 0) for (const [, value] of table.entries(Buffer.from([0x62, 0x02]))) {
    const row = parseRecord(value) as ManifestRow | null, body = row && ctx.bodies.get(row.pageId);
    if (!row || !body || row.stagingId || row.genFrom > body.generation || (row.genTo != null && row.genTo <= body.generation)) continue;
    addTo(ctx.manifest, row.pageId, row);
  }
  return ctx;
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

/** Sources whose facts name the page they were read from in the first word of `context` (its facts/privacy.rs). */
const PAGE_EXTRACTION_SOURCES = ['mcp:put_page', 'sync:import', 'file_upload', 'code_import', 'hook:writeback', 'mcp:extract_facts'];
/** The name of the page a fact was read from, as it was then; empty when it names none. */
function originOf(fact: Record<string, any>): string {
  return (/^(?:put_page|sync):(.*)$/s.exec(fact.source_session ?? '')?.[1] ?? (PAGE_EXTRACTION_SOURCES.includes(fact.source) ? trimSpaces(fact.context ?? '').split(' ')[0]! : '')).replace(/\.md$/, '');
}

/** The status a fact has by its own record and the withdrawal ledger, by the engine's rules (its facts.rs). */
function ownFactStatus(fact: Record<string, any>, ctx: Context, now: number): Status {
  if (fact.expired_at_us != null) return { status: 'withdrawn_or_expired', status_reason: 'withdrawn or replaced' };
  if (fact.valid_until_us != null && fact.valid_until_us <= now * 1000) return { status: 'withdrawn_or_expired', status_reason: 'past its end date' };
  const scope = `${fact.source_id}\0${fact.visibility}`, holder = fact.source_markdown_slug ?? '', entity = fact.entity_slug ?? null, entityPage = ctx.pageIds.get(`${fact.source_id}\0${entity}`);
  if (ctx.withdrawnFrom.has(scope) && FOLDS_DIFFER.test(fact.fact)) return { status: 'unconfirmed', status_reason: 'its text has letters this script cannot compare with the withdrawal list' };
  const nameOnly = entity !== null && !entity.includes('/') && (entityPage === undefined || ctx.deletedPages.has(entityPage));
  const covers = (subject: string): boolean => holder.startsWith(MEMBER_PAGE_PREFIX) ? subject === holder
    : subject === '*' || subject === (entity ?? '*') || (holder === SCOPE_PAGE_SLUG && subject === holder) || (nameOnly && !subject.startsWith(MEMBER_PAGE_PREFIX) && subject !== SCOPE_PAGE_SLUG);
  return claimHashes(String(fact.fact)).some(hash => ctx.withdrawals.get(`${scope}\0${hash}`)?.some(covers)) ? { status: 'withdrawn_or_expired', status_reason: 'withdrawn' } : { status: 'active' };
}

interface Status { status: string; status_reason?: string }
/** Whether a fact or take was still current: by its own record, and then by everything it depends on. `unconfirmed` means this script cannot tell. */
function statusOf(name: string, own: Status, ctx: Context): Status {
  if (own.status !== 'active') return own;
  const inputs = ctx.inputs.get(name) ?? [];
  if (inputs.some(input => input.startsWith('pages/') && ctx.deletedPages.has(Number(input.slice(6))))) return { status: 'withdrawn_or_expired', status_reason: 'from a deleted page' };
  if ([name, ...inputs].some(row => ctx.rederive.has(row) || ctx.quarantinedPages.has(Number(row.replace('pages/', ''))))) return { status: 'unconfirmed', status_reason: 'its page was set aside or waiting to be read again' };
  if (!verdictOn(ctx, name).sound) return { status: 'unconfirmed', status_reason: 'something it was made from, or a page it names, is gone or no longer current' };
  return own;
}

/** The types a label can call public: those the engine itself could mark owner-only. */
const ROW_TYPES = new Set(['pages', 'facts', 'takes', 'timeline_entries']);

/** Types whose record names its page only in the key: 8 bytes after the type. */
const PAGE_KEYED = new Set(['page_body_derivations', 'page_body_state', 'page_embedding_budget', 'contextual_retrieval_state', 'salience', 'page_extraction', 'page_extraction_state', 'guest_marks', 'guest_promotions', 'page_label_guards']);

/** Facts about a record that live in other records, or that a reader of the JSON should not have to work out. */
function labelsOf(kind: string, key: Buffer, record: Record<string, any>, ctx: Context, now: number): Record<string, unknown> {
  const labels: Record<string, unknown> = {}, name = `${kind}/${record.id}`, named: string[] = [];
  if (kind === 'pages') labels.status = record.deleted_at_us == null ? 'live' : 'deleted';
  if (kind === 'facts') Object.assign(labels, statusOf(name, ownFactStatus(record, ctx, now), ctx));
  if (kind === 'takes') Object.assign(labels, statusOf(name, record.active === false ? { status: 'inactive' } : ctx.rows.has(`pages/${record.page_id}`) ? { status: 'active' } : { status: 'withdrawn_or_expired', status_reason: 'from a deleted page' }, ctx));
  const pageAt = TYPES.has(key.toString('hex', 0, 1)) ? 1 : 2, keyed: Record<string, unknown> = PAGE_KEYED.has(kind) && key.length >= pageAt + 8 ? { page_id: Number(key.readBigUInt64BE(pageAt)) } : {};
  for (const [field, id] of Object.entries({ ...keyed, ...record })) {
    const page = /^(?:(.+)_)?page_id$|^pageId$/.exec(field), row = /(?:^|_)(fact|take)_id$/.exec(field);
    if (typeof id !== 'number' || !(page || row)) continue;
    named.push(row ? `${row[1]}s/${id}` : `pages/${id}`);
    if (!page) continue;
    labels[`${page[1] ?? 'page'}_slug`] = ctx.slugs.get(id)?.slug ?? null;
    if (ctx.deletedPages.has(id)) labels[`${page[1] ?? 'page'}_deleted`] = true;
  }
  if (ROW_TYPES.has(kind)) { const { access } = verdictOn(ctx, name); return { ...labels, owner_only: access === 'public' ? false : access === 'private' ? true : access }; }
  // What such a record repeats is not known for every type, so none is called public. It is private when its source, or a page, fact or take it names, is.
  const sources = [kind === 'sources' ? record.id : undefined, key.toString('utf8', pageAt).split('\0')[0], ...Object.entries(record).filter(([field]) => /(^|_)source_id$|^sourceId$/.test(field)).map(([, value]) => value)];
  return { ...labels, owner_only: ctx.allOwnerOnly || sources.some(source => ctx.rows.get(`sources/${source}`) === 'private') || named.some(row => verdictOn(ctx, row).access === 'private') || 'unknown' };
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
   * is taken or not allowed on some platform, and one import would take for a copy of an earlier page. Returns the path of a page that went there.
   */
  page(folder: string, record: Record<string, any>, render: (overrides: Record<string, unknown>) => string): string | null {
    const source = isValidSourceId(record.source_id) ? record.source_id : '_other', path = `${record.slug}.md`, text = render({});
    if (source !== '_other' && importsAs(path, text, record.slug) && slugPortabilityProblem(record.slug) === null && !/:|\.\//.test(path) && !this.isCopy(folder, source, path, text)) {
      try { this.write(join(this.root, folder, source, ...path.split('/')), text); return null; } catch (e) { if (!['EEXIST', 'ENOTDIR', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e; }
    }
    const file = `${folder}/_by-id/${source}/${Number(record.id)}.md`;
    this.write(join(this.root, file), render({ slug: record.slug }));
    return file;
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
    if (kind === 'pages' && record) exportPage(table, ctx, out, summary, key, record);
  }
  const accounted = Object.values(summary.exported).reduce((a, b) => a + b, summary.index_entries + summary.unreadable.filter(u => u.kind !== 'page body' && u.kind !== 'newest save').length);
  if (summary.records !== table.length || accounted !== summary.records) throw new RecoverError('count_mismatch', `The store holds ${table.length} records and ${accounted} were accounted for. Nothing was exported.`);
  summary.complete = summary.unreadable.length === 0;
}

function exportPage(table: RedbTable, ctx: Context, out: Output, summary: RecoverSummary, key: Buffer, record: Record<string, any>): void {
  const deleted = record.deleted_at_us != null, { access } = verdictOn(ctx, `pages/${record.id}`), ownerOnly = access !== 'public';
  try {
    const body = ctx.bodies.has(record.id) ? segmentedBody(table, ctx, record.id) : { truth: record.compiled_truth, timeline: record.timeline };
    if (typeof body.truth !== 'string') throw new Error('the page has no body text');
    const page = { ...record, compiled_truth: body.truth, timeline: body.timeline ?? '' } as unknown as Page;
    const file = out.page(`${ownerOnly ? 'owner-only-' : ''}${deleted ? 'deleted-' : ''}pages`, record, overrides => serializePageToMarkdown(page, record.tags ?? [], { frontmatterOverrides: overrides }));
    if (file) summary.pages_by_id.push({ id: record.id, source_id: record.source_id, slug: record.slug, file });
    if (access === 'unknown') summary.pages.unproven++;
    summary.pages[deleted ? ownerOnly ? 'deleted_owner_only' : 'deleted' : ownerOnly ? 'owner_only' : 'live']++;
  } catch (e) { summary.unreadable.push({ kind: 'page body', key_hex: key.toString('hex'), reason: `${record.slug}: ${(e as Error).message}` }); }
}

const README = (s: RecoverSummary): string => `This folder holds everything that could be read from a brain of the retired first Rust engine (brain ${s.brain_id}, store format ${s.format_version}).
It is private: it holds the full text of the brain and its settings.

pages/<source>/             live pages as Markdown. Import them with: gbrain import <this folder>/pages/<source> --source <source>
                            Register each source other than default first.
owner-only-pages/<source>/  ${s.owner_only_unknown ? 'every live page: this brain does not say reliably which pages are owner-only, so treat each as if it were.' : `live pages that were private, or that nothing in the brain proves public${s.pages.unproven ? ` (${s.pages.unproven}, counting deleted ones)` : ''}. In records/pages.jsonl the first kind has owner_only true, the second unknown.`} Look at each before you import it: gbrain import does not know it was here. To keep a page from others, give its frontmatter the line visibility: private.
deleted-pages/<source>/     pages that were deleted. Do not import them unless you want them back.
owner-only-deleted-pages/<source>/  deleted pages of the same two kinds.
.../_by-id/<source>/        pages gbrain import cannot take under their own name${s.pages_by_id.length ? ` (${s.pages_by_id.length} here, listed in manifest.json under pages_by_id)` : ' (none here)'}. Save each one with: gbrain put '<slug>' --source <source> < <file>
records/<type>.jsonl        every record as JSON, one per line, pages included, with every field and id the engine stored. gbrain cannot import these files.
records/index-entries.jsonl lookup entries, counters and vectors, which repeat the records or are computed from them.
backup-files/               only for a backup: the other files it held, such as the notes folder.
manifest.json               the layout version, the record counts, what was left out or unreadable, and the size and SHA-256 of every file.

Times ending in _us are microseconds since 1970. Save a fact or a take again as current only when its status is active. owner_only is false only where the brain proves that others could read the record. Treat true and unknown as private until you have read it.
More: ${DOCS} in the gbrain repository.
`;

/** The brain folder inside a gbrain-rust backup, unpacked under `partial`. The backup's other files stay in backup-files/. */
function unpackBackup(archive: string, partial: string): string {
  const kind = readBackupManifest(archive).kind;
  if (kind !== 'gbrain-rust') throw new RecoverError('not_a_rust_backup', `This is a ${kind} backup, not one of a Rust brain. Restore it with gbrain backup restore.`);
  const files = join(partial, 'backup-files'), store = join(partial, 'backup-store');
  readBackupArchive(archive, files);
  renameSync(join(files, 'store'), store);
  return store;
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
    const folder = isArchive ? unpackBackup(resolve(from), partial) : from, store = join(folder, 'records.redb');
    if (!existsSync(store) || !existsSync(join(folder, 'FORMAT'))) throw new RecoverError('not_a_store', `${from} is neither a Rust brain folder, which holds the files FORMAT and records.redb and is usually .gbrain/brain.rust, nor a gbrain-rust backup archive.`);
    const format = parseRecord(readFileSync(join(folder, 'FORMAT')));
    if (!Number.isInteger(format?.format_version)) throw new RecoverError('bad_format_file', 'The FORMAT file cannot be read.');
    if (!READ_FORMATS.includes(format!.format_version)) throw new RecoverError('unknown_format', `This brain has store format ${format!.format_version}. This script reads ${READ_FORMATS.join(', ')}, the formats released brains have.`);
    const copy = join(partial, 'records.redb.copy'), before = statSync(store);
    copyFileSync(store, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    chmodSync(copy, 0o600);
    const after = statSync(store);
    if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw new RecoverError('store_in_use', 'The brain changed while it was copied. Stop every gbrain process that uses it, then run this again.');
    const original = digestFile(copy), summary = newSummary(format as StoreFormat), table = openRedbTable(copy, 'kv');
    try { exportRecords(table, partial, summary); } finally { table.close(); }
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
    if (s.unreadable.length === 0) return 0;
    console.error(`${s.unreadable.length} record(s) could not be read. Everything else was exported. They are listed in ${join(resolve(to), 'manifest.json')}; keep the old brain folder.`);
    return 4;
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (!(e instanceof Error) || typeof code !== 'string') throw e;
    console.error(`${code}: ${e.message} Nothing was exported. The old brain was not changed. Guide: ${DOCS}`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
