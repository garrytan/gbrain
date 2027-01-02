/**
 * Reads a whole Postgres brain as lines, one row or one page a line, and only reads. It doesn't know what the lines are for: `gbrain engine copy` writes
 * them into a brain of the Rust engine and `gbrain engine compare` holds them against one, and a brain whose pages are files in Git can take the same.
 *
 * Every row comes twice: in the fields the other side has, and whole, as the text of its JSON, in `kept.postgres`. So whatever has no field there isn't
 * lost, and only the brain's owner gets it. Who may read what is asked with the SQL that Postgres itself answers a remote reader by.
 */
import { isDeepStrictEqual } from 'node:util';
import { endsInHashOf } from '../connectors/owner-labels.ts';
import { readConnectorCursorState, type ConnectorSourceRow } from '../connectors/item-holds-store.ts';
import { readBlobs } from '../persistence/git-gap.ts';
import { exactNumbers } from './exact-numbers.ts';
import type { OwnCheckouts } from './own-checkouts.ts';
import type { BrainEngine } from '../engine.ts';
import { gmailRedactionOn } from '../google/gmail-redact.ts';
import { dropHeldFenceRows } from '../eligibility/stamp.ts';
import { heldRowsForCaller, worldLinkContexts } from '../eligibility/fence-overlay.ts';
import { privateSourceOwner } from '../access/private-source.ts';
import { ownerOnlySourceSql } from '../access/owner-only.ts';
import { PRIVATE_NOTES, SEARCH_SETTINGS } from '../rust-next/search-settings.ts';
import { LATEST_VERSION } from '../migrate.ts';
import { noteSchemaVersion } from '../migrate-pending.ts';
import { opError } from '../ops/contract.ts';
import { overlayCanonicalBodies } from '../page-state/snapshot.ts';
import type { PageWithdrawal } from '../page-state/types.ts';
import { resolveReadEligibility, type ReadEligibility } from '../eligibility/policy.ts';
import { pageEligibleSql, projectionEligibleSql, rederiveHiddenSql } from '../eligibility/sql.ts';
import { isSourceFederated } from '../sources-load.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { remoteReadCuts, sanitizeRemoteBody } from '../remote-body.ts';
import { stampTrustMarker } from '../trust/channel.ts';
import { isTrustTier } from '../trust/tier.ts';
import type { Page } from '../types.ts';
import { resolveActiveEmbeddingColumnFromEngine } from '../search/embedding-column.ts';
import {
  accessAllowedSql, isPrivacyPrivatePage, namesReadersSql, openLinkSql, ownerOnlyTakeAllowedSql, ownerOnlyTimelineAllowedSql, privateFactFilterForCaller, privatePagesFilterFragment, privateSnapshotFilterFragment,
  privateTimelineEventFilterFragment, readHonorAliases, readersAllowedSql,
} from '../search/private-visibility.ts';
import { ENDED_FACT_SQL } from '../search/fact-relevance.ts';
import { chunkGenerationFilter, safeChunksFilter, servedTextProjectionFilter } from '../search/safe-chunks.ts';
import { purgedBeside, purgedItem, purgedNames, type GoogleSoFar } from '../rust-next/google-settings.ts';
import type { GoogleSourceState } from '../google/types.ts';
import { FATES, KEPT_WITH_PAGE, LEFT_OUT, LEFT_OUT_COLUMNS, ONLY_OURS, REFUSED, STOP_A_MOVE } from './tables.ts';
import { countWaiting } from './waiting.ts';

type Raw = Record<string, unknown>;
type Reader = BrainEngine;

export interface Survey {
  /** Which brain it is, and in which state. Another state is another copy. */
  from: Raw;
  /** The other side's name for the embeddings search uses, and how long they are. */
  columns: Record<string, number>;
  /** Rows by table, of every table that has any. */
  rows: ReadonlyMap<string, number>;
  /** What stays behind because its owner said so. */
  leftOut: Array<{ kind: string; what: string; rows: number; /** It came in while the brain was copied, and nobody named it. */ late?: true }>;
  /** Logs, jobs and caches with rows in them. */
  notNeeded: Array<{ table: string; rows: number }>;
  /** Settings by name. Their values can be keys, so nobody prints them. */
  settings: string[];
  /** Those that a rust-next brain has too, with their values. Yes or no is what Postgres makes of it: anything but `true` and `1` is no. */
  searchSettings: Record<string, string>;
  /** How many proposals and held saves wait for the owner's decision. */
  waiting: number;
  /** Things the owner should know, each with a count. */
  notes: Record<string, number>;
  highestPage: number;
  /** The number of a fact there is this and its own number here, so what is said about it there can be brought back. A comparison takes the number the copy was made with, or one new page would make every fact another. */
  factsAfter: number;
  column: { name: string; dims: number; model: string };
  /** What is limited to certain readers is for the brain's owner alone in the copy, because its owner said so. */
  limitedAsPrivate: boolean;
  /** The sources that go on in the repository they have, and where each of their pages is in it. */
  own?: OwnCheckouts;
  /** SQL over `v`: the list that this older version had leaves the brain's owner out, so it stays beside its page. A way back reads the old brain as it is and has none. */
  closedVersion?: string | null;
}

/** The one of the refused tables that a copy can keep beside its source, once the pages under its rules are private. */
const FOLDER_RULES = 'access_rules';
const PAGES_AT_ONCE = 200;
const BYTES_AT_ONCE = 16 << 20;
const FACTS_AT_ONCE = 1000;
const LINKS_AT_ONCE = 100;

const time = (column: string) => `COALESCE(to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), '')`;
/** A day stays one, and another time keeps its hour. */
const day = (column: string) => `CASE WHEN ${column} = date_trunc('day', ${column}) THEN to_char(${column}, 'YYYY-MM-DD') ELSE ${time(column)} END`;
/** Whether everybody who may read its source reads this page. One whose text was made from something purged since is shown to nobody until it's made again. */
export const openPage = (p: string) => `(${privatePagesFilterFragment(p)} AND ${rederiveHiddenSql('pages', p)})`;
/** Whether Postgres shows this to anybody at all, the owner included. The brain's own setting may hide what came from outside. */
export const pageShown = (policy: ReadEligibility) => `(${rederiveHiddenSql('pages', 'p')} AND ${pageEligibleSql('p', policy)})`;
/** One that has ended is shown only if something took its place, and never if its claim was withdrawn. */
export const factShown = (policy: ReadEligibility) => `(${projectionEligibleSql('facts', 'f', policy)} AND (f.expired_at IS NULL OR (${ENDED_FACT_SQL})))`;
export const openFact = (policy: ReadEligibility) => `(f.visibility = 'world' AND ${privateFactFilterForCaller('f')} AND ${factShown(policy)})`;
export const openVersion = () => `(${privateSnapshotFilterFragment('v')} AND ${readersAllowedSql('v', [], 'snapshot')} AND NOT COALESCE(v.frontmatter ? 'pinned_question', false))`;
export const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const n = (v: unknown) => Number(v ?? 0);
const s = (v: unknown) => (v == null ? '' : String(v));
/** Fields that are empty are left out, as the other side writes them. */
function filled(row: Raw): Raw {
  return Object.fromEntries(Object.entries(row).filter(([, v]) => v !== '' && v !== 0 && v !== false && v != null && !(Array.isArray(v) && v.length === 0)));
}
function group<T extends Raw>(rows: T[], by: string): Map<number, T[]> {
  const all = new Map<number, T[]>();
  for (const row of rows) { const at = n(row[by]); const list = all.get(at); if (list) list.push(row); else all.set(at, [row]); }
  return all;
}
const kept = (row: unknown, rows?: Record<string, string[]>) => ({ postgres: s(row), ...(rows && Object.keys(rows).length ? { rows } : {}) });

/** The transaction every read is in: one moment of the brain, and no write. Postgres would compile the long statements about who may read for longer than it runs them. */
export async function atOneMoment(tx: Reader): Promise<void> {
  await tx.executeRaw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  for (const set of ["TIME ZONE 'UTC'", 'statement_timeout = 0', 'idle_in_transaction_session_timeout = 0', 'extra_float_digits = 1', 'jit = off']) await tx.executeRaw(`SET LOCAL ${set}`);
}

/** Everything that is there, before anything is copied. Refuses what the copy can't hold and nobody named. `begun`: that was asked before this copy was begun, and what came in since is left out and said to be. */
export async function survey(tx: Reader, columnName: (model: string, dims: number) => string, leaveOut: readonly string[], limitedAsPrivate = false, begun = false): Promise<Survey> {
  const kinds = [...Object.keys(LEFT_OUT), ...Object.keys(LEFT_OUT_COLUMNS)];
  const odd = leaveOut.find(k => !kinds.includes(k));
  if (odd !== undefined) throw opError('invalid_params', `--leave-out has no kind ${odd}.`, `The kinds are ${kinds.join(', ')}.`);
  // The rules about who reads what are written for a schema. Without its version they close everything.
  const version = n(await tx.getConfig('version'));
  if (version !== LATEST_VERSION) {
    throw opError('config_error', `This brain has schema version ${version}, and this gbrain copies version ${LATEST_VERSION}.`, version < LATEST_VERSION ? 'Run gbrain init --migrate-only, then the copy again.' : 'Upgrade gbrain first.');
  }
  noteSchemaVersion(tx, version);
  await readHonorAliases(tx);
  const count = async (sql: string) => n((await tx.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM ${sql}`))[0]?.n);
  const names = await tx.executeRaw<{ name: string; readable: boolean }>(`SELECT c.relname AS name, has_table_privilege(c.oid, 'SELECT') AS readable FROM pg_class c
    WHERE c.relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = 'pages'::regclass) AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') ORDER BY 1`);
  const rows = new Map<string, number>();
  // Another program's table may belong to a role that lets nobody else read it, and counting it would end the transaction.
  const closed = new Set(names.filter(t => !t.readable && !FATES.has(t.name)).map(t => t.name));
  for (const { name } of names) { const there = closed.has(name) ? 0 : await count(quoted(name)); if (there > 0 || closed.has(name)) rows.set(name, there); }

  const refusals: string[] = [];
  const left = new Map<string, number>();
  const notNeeded: Survey['notNeeded'] = [];
  const unknown: string[] = [], stop = new Set<string>();
  for (const [table, there] of rows) {
    const fate = FATES.get(table);
    if (fate === undefined) {
      unknown.push(closed.has(table) ? `${table} (not counted, because gbrain may not read it)` : table);
      left.set('other-tables', (left.get('other-tables') ?? 0) + there);
      if (!leaveOut.includes('other-tables') && !begun) refusals.push(closed.has(table) ? `${table}: gbrain may not read this table.` : `${table} (${there} rows): this version doesn't know what is in this table.`);
    }
    else if (fate === 'refused' && limitedAsPrivate && table === FOLDER_RULES) continue;
    else if (fate === 'refused') refusals.push(`${table} (${there} rows): ${REFUSED[table]}. A copy without them would show pages to people who may not read them.`);
    else if (fate === 'not_needed') notNeeded.push({ table, rows: there });
    else if (typeof fate === 'object') {
      left.set(fate.leave_out, (left.get(fate.leave_out) ?? 0) + there);
      if (STOP_A_MOVE.has(table)) stop.add(fate.leave_out);
    }
  }
  for (const [kind, isOurs] of Object.entries(ONLY_OURS)) {
    if (!left.has(kind) || leaveOut.includes(kind) || (await tx.executeRaw<{ ours: boolean }>(`SELECT ${isOurs} AS ours`))[0]?.ours !== true) continue;
    left.delete(kind);
    notNeeded.push(...LEFT_OUT[kind]!.tables.flatMap(table => (rows.has(table) ? [{ table, rows: rows.get(table)! }] : [])));
  }
  if (!rows.has('sources')) refusals.push('It has no source, so nothing in it belongs anywhere.');
  const readers = await count(`pages p WHERE ${namesReadersSql('p')} OR cardinality(p.page_readers) > 0 OR cardinality(p.folder_rule_ids) > 0`);
  if (readers && !limitedAsPrivate) refusals.push(`${readers} pages that name who may read them. The copy knows open pages and private ones, nothing between.`);
  const labelled = await count('access_members WHERE labelled_only');
  if (labelled && !limitedAsPrivate) refusals.push(`${labelled} members who may read only pages that name them.`);

  // The embeddings search uses, and any other there are.
  const active = await resolveActiveEmbeddingColumnFromEngine(tx);
  const said = new Map((await tx.executeRaw<{ key: string; value: string }>('SELECT key, value FROM config ORDER BY key')).map(c => [c.key, c.value]));
  const model = active.embeddingModel || said.get('embedding_model') || '';
  const columns = await tx.executeRaw<{ name: string; dims: number }>(`SELECT a.attname AS name, a.atttypmod AS dims FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = 'content_chunks'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND t.typname IN ('vector', 'halfvec') ORDER BY 1`);
  const dims = n(columns.find(c => c.name === active.name)?.dims) || active.dimensions;
  for (const c of columns) {
    if (c.name === active.name) continue;
    const kind = ['embedding_image', 'embedding_multimodal'].includes(c.name) ? 'image-embeddings' : 'other-embeddings';
    const there = await count(`content_chunks WHERE ${quoted(c.name)} IS NOT NULL`);
    if (there) left.set(kind, (left.get(kind) ?? 0) + there);
  }
  const short = (m: string) => `lower(regexp_replace(${m}, '^.*[:/]', ''))`;
  // Without a model nobody can say what a question has to be embedded with, so none of them is of use.
  const others = await count(`content_chunks cc WHERE cc.${quoted(active.name)} IS NOT NULL${model ? ` AND cc.model IS NOT NULL AND ${short('cc.model')} <> ${short(`'${model.replaceAll("'", "''")}'`)}` : ''}`);
  if (others) left.set('other-embeddings', (left.get('other-embeddings') ?? 0) + others);
  const waiting = left.has('proposals') ? await countWaiting(tx) : 0;
  const what = (kind: string) => kind === 'proposals' ? `${LEFT_OUT[kind]!.what} (${waiting} do now)` : kind === 'other-tables' ? `${LEFT_OUT_COLUMNS[kind]}: ${unknown.join(', ')}` : LEFT_OUT[kind]?.what ?? LEFT_OUT_COLUMNS[kind as keyof typeof LEFT_OUT_COLUMNS];
  const isLate = (kind: string) => begun && !stop.has(kind) && !leaveOut.includes(kind);
  const unnamed = [...left].filter(([kind]) => !leaveOut.includes(kind) && !isLate(kind));
  refusals.push(...unnamed.filter(([kind]) => kind !== 'other-tables').map(([kind, there]) => `${kind} (${there} rows): ${what(kind)}. The copy has no place for them.`));
  if (refusals.length) {
    const limited = !limitedAsPrivate && (readers || labelled || rows.has(FOLDER_RULES)) ? ' To have what is limited private there, for the brain\'s owner alone, add --limited-as-private to the command.' : '';
    throw opError('invalid_params', `${begun ? 'This came into the brain while it was copied, and the copy can\'t hold it' : 'Nothing was copied, because the copy can\'t hold all of this brain'}:\n${refusals.map(r => `  - ${r}`).join('\n')}`,
      unnamed.length ? `To copy the rest without these kinds, name them: --leave-out ${[...new Set([...leaveOut, ...unnamed.map(u => u[0])])].join(',')}. The brain itself keeps them.${begun ? ' The same command with that goes on from what is copied.' : ''}${limited}` : `Keep this brain on Postgres.${limited}`);
  }

  // chunk-visibility-ok: counts and the highest number only, to know whether the brain is still the same
  const [brain] = await tx.executeRaw<Raw>(`SELECT current_database() AS database, (SELECT brain_id::text FROM persistence_brain LIMIT 1) AS brain,
    (SELECT max(id) FROM pages)::text AS pages, (SELECT max(updated_at) FROM pages)::text AS pages_at, (SELECT max(id) FROM facts)::text AS facts,
    (SELECT max(greatest(created_at, last_written_at, expired_at, embedded_at)) FROM facts)::text AS facts_at, (SELECT max(updated_at) FROM takes)::text AS takes_at,
    (SELECT max(id) FROM page_versions)::text AS versions, (SELECT max(id) FROM links)::text AS links, (SELECT max(id) FROM timeline_entries)::text AS entries, (SELECT max(id) FROM content_chunks)::text AS chunks`);
  const copied = Object.fromEntries([...rows].filter(([t]) => FATES.get(t) === 'copied' || FATES.get(t) === 'kept' || (limitedAsPrivate && t === FOLDER_RULES)));
  return {
    from: { ...brain, rows: copied, leave_out: [...leaveOut, ...[...left.keys()].filter(isLate)].sort(), format: 3, ...(limitedAsPrivate ? { limited_as_private: true } : {}) }, limitedAsPrivate,
    columns: model ? { [columnName(model, dims)]: dims } : {},
    rows, leftOut: [...left].map(([kind, there]) => ({ kind, what: what(kind), rows: there, ...(isLate(kind) ? { late: true as const } : {}) })), notNeeded, waiting, settings: [...said.keys()],
    searchSettings: searchSettingsOf(key => said.get(key)),
    notes: {
      'pages are limited to certain readers in Postgres, and only for the owner in the copy': readers,
      'folder rules are kept for the owner. What is saved in those folders of the copy is private': rows.get(FOLDER_RULES) ?? 0,
      'members read only pages that name them in Postgres, and are disabled in the copy': labelled,
      'embeddings of facts and takes, which are made again from their text': await count('facts WHERE embedding IS NOT NULL') + await count('takes WHERE embedding IS NOT NULL'),
      'chunks of older texts, which no search reads': await count(`content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE NOT ${chunkGenerationFilter('p', 'cc')}`),
    },
    highestPage: n(brain?.pages), factsAfter: n(brain?.pages), column: { name: active.name, dims, model },
  };
}

/** The numbers that a brain's copy was made with, by what it says it was made from. */
export function numbersOf(from: Record<string, unknown>): { highestPage: number; factsAfter: number } {
  return { highestPage: n(from.pages), factsAfter: n(from.facts_after ?? from.pages) };
}

/** What this brain's config table says about searching, in the words of the Rust engine. */
export function searchSettingsOf(said: (key: string) => string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SEARCH_SETTINGS) {
    const value = said(key);
    if (value == null) continue;
    out[key] = key === PRIVATE_NOTES ? String(!['off', 'false', '0', 'no'].includes(value.trim().toLowerCase())) : /abled$/.test(key) ? String(value === '1' || value.toLowerCase() === 'true') : value;
  }
  return out;
}

/** How many of each kind the other side has to have, counted by the database alone. */
export async function countAgain(tx: Reader): Promise<Record<string, number>> {
  const [row] = await tx.executeRaw<Record<string, string>>(`SELECT (SELECT count(*) FROM pages)::text AS pages, (SELECT count(*) FROM page_versions)::text AS versions,
    (SELECT count(*) FROM links)::text AS links, (SELECT count(*) FROM timeline_entries)::text AS entries, (SELECT count(*) FROM takes)::text AS takes, (SELECT count(*) FROM facts)::text AS facts,
    (SELECT count(*) FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE ${chunkGenerationFilter('p', 'cc')})::text AS chunks`);
  return Object.fromEntries(Object.entries(row ?? {}).map(([k, v]) => [k, n(v)]));
}

/** What was sent, and the few rows that went into `kept` because the other side would have shown them to somebody. */
export interface Sent { private_pages: number; private_versions: number; private_facts: number; hidden_pages: number; hidden_facts: number; hidden_entries: number; hidden_takes: number; hidden_links: number; hidden_versions: number; zero_embeddings: number; hidden_passages: number; missing_version_texts: number }
export const nothingSent = (): Sent => ({ private_pages: 0, private_versions: 0, private_facts: 0, hidden_pages: 0, hidden_facts: 0, hidden_entries: 0, hidden_takes: 0, hidden_links: 0, hidden_versions: 0, zero_embeddings: 0, hidden_passages: 0, missing_version_texts: 0 });

/** Pages and facts by their numbers in Postgres, in ascending order. */
export interface Only { pages: number[]; facts: number[] }
/** All lines after the first. `after` is the number of the last page or fact the other side has already. With `only`, these pages and facts and everything that isn't on a page. */
export async function* readBrain(tx: Reader, seen: Survey, after: number, sent: Sent, only?: Only): AsyncGenerator<string> {
  const line = (what: Raw) => `${JSON.stringify(what)}\n`;
  const owner = await ownerOf(tx);
  if (owner) yield line({ settings: { owner } });
  const closed = new Set<string>();
  const policy = await resolveReadEligibility({ engine: tx });
  for await (const source of sources(tx, seen)) {
    if (source.owner_only) closed.add(s(source.id));
    yield line({ source });
  }
  for (const member of await members(tx, seen.limitedAsPrivate)) yield line({ member });
  for (let last = after, at = 0; last < seen.highestPage;) {
    const ids = await nextPages(tx, last, only?.pages.slice(at, at + PAGES_AT_ONCE));
    if (ids.length === 0) break;
    last = ids.at(-1)!;
    at += ids.length;
    for (const page of await pages(tx, seen, ids, closed, policy, sent)) yield line({ page });
  }
  yield* facts(tx, seen, Math.max(0, after - seen.factsAfter), closed, policy, sent, only?.facts);
  for (const p of await tx.executeRaw<Raw>('SELECT DISTINCT source_id AS source, content_hash FROM page_purges WHERE content_hash IS NOT NULL ORDER BY 1, 2')) yield line({ purged: p });
  // A purge from before it noted the item is known by the name of its page, and a name can say what was in a mail, so a hash of it goes along.
  for (const p of await tx.executeRaw<Raw>(`SELECT DISTINCT p.source_id AS source, p.slug FROM page_purges p JOIN sources x ON x.id = p.source_id WHERE x.config->>'kind' = 'google'
    AND NOT EXISTS (SELECT 1 FROM page_purges m WHERE (m.source_id, m.slug, m.request_id) = (p.source_id, p.slug, p.request_id) AND starts_with(m.content_hash, 'item:')) ORDER BY 1, 2`)) {
    for (const content_hash of purgedNames(s(p.slug))) yield line({ purged: { source: p.source, content_hash } });
  }
  // One that noted no item because another page named the contact goes along with that contact.
  for (const p of await tx.executeRaw<Raw>(`SELECT DISTINCT p.source_id AS source, p.slug, q.frontmatter->>'google_contact_id' AS id FROM page_purges p
    JOIN pages q ON q.source_id = p.source_id AND q.deleted_at IS NULL AND q.created_at < p.purged_at AND q.frontmatter->>'google_contact_id' IS NOT NULL
    WHERE p.content_hash = 'item:' || encode(sha256(convert_to('{"purge":"' || p.request_id || '"}', 'UTF8')), 'hex')
    AND NOT EXISTS (SELECT 1 FROM page_purges m WHERE (m.source_id, m.slug, m.request_id) = (p.source_id, p.slug, p.request_id) AND starts_with(m.content_hash, 'item:') AND m.content_hash <> p.content_hash) ORDER BY 1, 2, 3`)) {
    const [slug, id] = [s(p.slug), s(p.id)];
    yield line({ purged: { source: p.source, content_hash: endsInHashOf(slug, id) ? purgedItem('google_contact_id', id, slug)[0] : purgedBeside(slug, id) } });
  }
  for (const w of await tx.executeRaw<Raw>(`SELECT source_id AS source, subject, fact_hash AS fingerprint FROM fact_withdrawals
    UNION SELECT source_id, subject, fact_hash FROM fact_purges ORDER BY 1, 2, 3`)) yield line({ withdrawn: { source: s(w.source), subject: s(w.subject), fingerprint: s(w.fingerprint) } });
  yield line({ end: {} });
}

const ownerOf = async (tx: Reader) => s((await tx.executeRaw<{ value: string }>("SELECT value FROM config WHERE key = 'access.owner_member'"))[0]?.value);
async function members(tx: Reader, limitedAsPrivate: boolean): Promise<Raw[]> {
  return (await tx.executeRaw<Raw>(`SELECT m.id, COALESCE(m.email, '') AS email, m.disabled_at IS NOT NULL OR m.tombstoned_at IS NOT NULL OR (m.labelled_only AND ${limitedAsPrivate}) AS disabled, to_jsonb(m)::text AS row,
      ARRAY(SELECT group_id FROM access_group_members g WHERE g.member_id = m.id ORDER BY 1) AS groups FROM access_members m ORDER BY m.id`))
    .map(m => ({ ...filled({ id: m.id, email: m.email, groups: m.groups, disabled: m.disabled }), kept: kept(m.row) }));
}
/** Who may read what, as the copy is told. */
export interface Access { sources: Raw[]; members: Raw[]; owner: string }
export const sameAccess = (a: Raw, b: Raw) => isDeepStrictEqual(filled({ ...a, kept: null }), filled({ ...b, kept: null }));
export async function readAccess(tx: Reader, seen: Survey): Promise<Access> {
  const all: Raw[] = [];
  for await (const source of sources(tx, seen)) all.push(source);
  return { sources: all, members: await members(tx, seen.limitedAsPrivate), owner: await ownerOf(tx) };
}

/** The rows of `table` as text whose page or row isn't there any more, by the source they are kept beside. */
async function* sources(tx: Reader, seen: Survey): AsyncGenerator<Raw> {
  const all = await tx.executeRaw<Raw>(`SELECT x.id, x.incarnation::text AS incarnation, x.local_path, x.archived, x.config, to_jsonb(x)::text AS row, ${ownerOnlySourceSql('x.id')} AS owners_alone,
    ARRAY(SELECT member_id FROM access_member_sources m WHERE m.source_id = x.id ORDER BY 1) AS readers FROM sources x ORDER BY x.id`);
  const beside = new Map<string, Record<string, string[]>>();
  const keep = (table: string, source: unknown, row: unknown) => {
    const at = all.some(x => x.id === source) ? s(source) : s(all[0]?.id);
    const its = beside.get(at) ?? {};
    beside.set(at, its);
    (its[table] ??= []).push(s(row));
  };
  for (const [table, on] of Object.entries(KEPT_WITH_PAGE)) {
    if (!seen.rows.has(table)) continue;
    for (const r of await tx.executeRaw<Raw>(`SELECT ${on.source}::text AS source, to_jsonb(t)::text AS row FROM ${table} t WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE ${on.page}) ORDER BY 1, 2`)) keep(table, r.source, r.row);
  }
  for (const [table, on] of Object.entries(WITH_ROW)) {
    if (!seen.rows.has(table)) continue;
    const there = Object.keys(ROWS_OF_PAGE).map(of => `t.${on.table} = '${of}' AND EXISTS (SELECT 1 FROM ${of} r WHERE r.id = ${asId(`t.${on.id}`)})`);
    for (const r of await tx.executeRaw<Raw>(`SELECT ${on.source}::text AS source, to_jsonb(t)::text AS row FROM ${table} t
      WHERE NOT (${[...there, `t.${on.table} = 'facts' AND EXISTS (SELECT 1 FROM facts r WHERE r.id = ${asId(`t.${on.id}`)})`].join(' OR ')}) ORDER BY 1, 2`)) keep(table, r.source, r.row);
  }
  // The copy has less room for these than Postgres: a hash, a name.
  for (const table of ['access_groups', 'access_group_members', 'access_member_sources', 'page_purges', 'fact_withdrawals', 'fact_purges', FOLDER_RULES]) {
    if (!seen.rows.has(table)) continue;
    for (const r of await tx.executeRaw<Raw>(`SELECT to_jsonb(t)->>'source_id' AS source, to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1, 2`)) keep(table, r.source, r.row);
  }
  for (const x of all) {
    const config = typeof x.config === 'string' ? JSON.parse(x.config) as unknown : x.config;
    if ((config as Raw | null)?.kind === 'google') keep('google', x.id, JSON.stringify(await readSoFar(tx, { ...x, config } as unknown as ConnectorSourceRow)));
    const its = beside.get(s(x.id));
    // Whoever a source is shared with reads it, and only the brain's owner what is private in it. The other side would let `owners` and `private_to` read that too, and commit it for the second.
    const ownersAlone = x.owners_alone === true;
    yield { ...filled({ id: x.id, owner_only: ownersAlone || x.archived === true || privateSourceOwner(config) !== null || !isSourceFederated(config), all_private: ownersAlone, readers: ownersAlone ? [] : x.readers, archived: x.archived }), kept: kept(x.row, its) };
  }
}

/** How far a Google source has read, so that the other side can go on from there. A state file that isn't JSON says nothing: everything is listed again then. */
async function readSoFar(tx: Reader, source: ConnectorSourceRow): Promise<GoogleSoFar> {
  const state = await readConnectorCursorState(tx, source).catch(e => { if (e instanceof SyntaxError) return null; throw e; }) as unknown as GoogleSourceState | null;
  const { gmail_history_id, gmail_backfill_done, gmail_backfill_cutoff_ms, gmail_gap_after_ms, gmail_gap_floor_ms, gmail_newest_ms, gmail_pending_thread_ids, calendar_sync_token, calendar_id, calendar_horizon_ms,
    contacts_sync_token, contacts_person_fields, contacts_relist, contact_groups, contact_ids } = state ?? {} as Partial<GoogleSourceState>;
  return { gmail_history_id, gmail_backfill_done, gmail_backfill_cutoff_ms, gmail_gap_open: gmail_gap_after_ms != null || gmail_gap_floor_ms != null, gmail_newest_ms, gmail_pending_thread_ids, calendar_sync_token, calendar_id, calendar_horizon_ms,
    contacts_sync_token, contacts_person_fields, contacts_relisting: !!contacts_relist, contact_groups, contact_ids, failing: Object.keys((state?.item_holds as { items?: object } | undefined)?.items ?? {}), redact: await gmailRedactionOn(tx) };
}

/** Rows that say something about another row. */
export const WITH_ROW: Record<string, { table: string; id: string; source: string }> = {
  derivation_inputs: { table: 'derived_table', id: 'derived_id', source: 't.source_id' },
  needs_rederive: { table: 'derived_table', id: 'derived_id', source: 't.source_id' },
  owner_only_marks: { table: 'row_table', id: 'row_id', source: 'NULL' },
};
/** A row's number that a table keeps as text, as a number again, or null if no row can have it. Compared as text, every row of the brain would be read for each of them. */
const asId = (column: string) => `(CASE WHEN ${column} ~ '^(0|-?[1-9][0-9]{0,17})$' THEN ${column} END)::bigint`;
/** What the page of a row is, in SQL over `r`. */
export const ROWS_OF_PAGE: Record<string, string> = { pages: 'r.id', timeline_entries: 'r.page_id', takes: 'r.page_id', links: 'r.from_page_id', page_versions: 'r.page_id' };

/** The next pages, as many as fit into memory with all their versions. */
async function nextPages(tx: Reader, after: number, only?: number[]): Promise<number[]> {
  const next = await tx.executeRaw<Raw>(`SELECT p.id, octet_length(p.compiled_truth) + octet_length(p.timeline) + COALESCE(p.body_bytes, 0)
      + (SELECT COALESCE(sum(octet_length(v.compiled_truth) + octet_length(COALESCE(v.timeline, '')) + COALESCE(v.body_bytes, 0)), 0) FROM page_versions v WHERE v.page_id = p.id) AS size
    FROM pages p WHERE p.id > $1${only ? ' AND p.id = ANY($2::int[])' : ''} ORDER BY p.id LIMIT ${PAGES_AT_ONCE}`, only ? [after, only] : [after]);
  let size = 0;
  const fit = next.filter((p, i) => (size += n(p.size)) <= BYTES_AT_ONCE || i === 0);
  return next.slice(0, fit.length).map(p => n(p.id));
}

/** The text of a page or version that is stored in pieces. */
async function pieces(tx: Reader, of: Array<{ page: number; generation: number; bytes: number }>): Promise<Array<{ truth: string; timeline: string } | null>> {
  const all = [];
  for (const { page, generation, bytes } of of) {
    const parts = await tx.executeRaw<Raw>(`SELECT m.region, convert_from(string_agg(x.body, ''::bytea ORDER BY m.seq), 'UTF8') AS text, sum(m.byte_len) AS bytes
      FROM page_body_manifest m JOIN page_segment_texts x ON (x.source_id, x.sha256) = (m.source_id, m.sha256)
      WHERE m.page_id = $1 AND m.staging_id IS NULL AND m.gen_from <= $2 AND (m.gen_to IS NULL OR m.gen_to > $2) GROUP BY m.region`, [page, generation]);
    const region = (name: string) => s(parts.find(p => p.region === name)?.text);
    const text = { truth: region('truth'), timeline: region('timeline') };
    all.push(Buffer.byteLength(text.truth) + Buffer.byteLength(text.timeline) === bytes ? text : null);
  }
  return all;
}

/** Postgres keeps the row of a forgotten fact in the stored text and strikes it whenever somebody reads the page, and leaves out one that was purged. The other side reads the text as it is. */
async function withoutForgotten(tx: Reader, page: Raw): Promise<{ compiled_truth: string; timeline: string }> {
  const [truth, timeline] = [s(page.compiled_truth), s(page.timeline)];
  if (!`${truth}${timeline}`.includes('gbrain:facts:begin')) return { compiled_truth: truth, timeline };
  const own = await tx.executeRaw<PageWithdrawal>(`SELECT visibility, fact_hash, ${time('withdrawn_at')} AS withdrawn_at, false AS purged FROM fact_withdrawals WHERE (source_id, subject) = ($1, $2)
    UNION ALL SELECT visibility, fact_hash, ${time('purged_at')}, true FROM fact_purges WHERE (source_id, subject) = ($1, $2) ORDER BY 1, 2`, [page.source_id, page.slug]);
  const ofAll = { count: 1, latest: null, world_only: false };
  return overlayCanonicalBodies((sql, params) => tx.executeRaw(sql, params), truth, timeline, own, { sourceId: s(page.source_id), marker: ofAll, withdrawalMarker: ofAll });
}

/** What everybody who may read the page gets of its text, as get_page answers it. Null if that is all of it. */
async function openText(tx: Reader, page: Raw, truth: string, timeline: string, openTakes?: ReadonlySet<number>): Promise<[string, string] | null> {
  if (!`${truth}${timeline}`.includes('gbrain:')) return null;
  const omitRows = await heldRowsForCaller(tx, true, { sourceId: s(page.source_id), slug: s(page.slug), compiled_truth: truth, timeline });
  const clean = (text: string) => sanitizeRemoteBody(text, { includeWithdrawn: true, keepMaterializedMarkers: true, omitRows, openTakes });
  const open: [string, string] = [clean(truth), clean(timeline)];
  return open[0] === truth && open[1] === timeline ? null : open;
}

/** The page as a file in its source's repository, which others may get. So an open page has only what everybody reads there, and a private one stays out of Git and has all. */
async function fileOf(tx: Reader, p: Raw, tags: string[], openTakes: ReadonlySet<number>): Promise<{ made: { file: string } | { no_file: string }; isAll: boolean }> {
  const [truth, timeline] = [s(p.compiled_truth), s(p.timeline)];
  if (!p.private && [truth, timeline].some(remoteReadCuts)) return { made: { no_file: 'a facts or takes table in its text is broken, so others get only a part of the page' }, isAll: false };
  const cut = p.private ? null : await openText(tx, p, truth, timeline, openTakes), [compiled_truth, dated] = cut ?? [truth, timeline];
  const said: unknown = JSON.parse(fieldsOf(p));
  const fields = isPlainObject(said) ? said : {};
  return { isAll: cut === null, made: { file: serializePageToMarkdown({ slug: p.slug, type: p.type, title: p.title, compiled_truth, timeline: dated, frontmatter: isTrustTier(p.trust_tier) ? stampTrustMarker(fields, p.trust_tier) : fields } as Page, tags, p.private ? { frontmatterOverrides: { visibility: 'private' } } : {}) } };
}
/** Reads what is stored in pieces. */
async function wholeTexts(tx: Reader, rows: Raw[]): Promise<void> {
  const inPieces = rows.filter(p => p.body_storage === 'segmented');
  const texts = await pieces(tx, inPieces.map(p => ({ page: n(p.id), generation: n(p.body_generation), bytes: n(p.body_bytes) })));
  for (const [i, p] of inPieces.entries()) {
    const text = texts[i];
    if (!text) throw opError('internal_error', `The text of ${s(p.source_id)}/${s(p.slug)} is stored in pieces and one is missing, so nothing after it was copied.`, 'Run gbrain doctor on the Postgres brain, then the copy again.');
    p.compiled_truth = text.truth; p.timeline = text.timeline;
  }
}
/** Nothing but the page itself, or one that it was made from, closes it. */
export const mayOpen = () => `(${accessAllowedSql('p', [])} AND ${rederiveHiddenSql('pages', 'p')})`;
/** Closed only with a page that it was made from. */
const isMadeFrom = (p: Raw) => p.private === true && p.may_open === true && !saysPrivate(p) && ![s(p.compiled_truth), s(p.timeline)].some(remoteReadCuts);
/** Those of these pages that are closed only with a page they were made from. */
export async function madeFromOthers(tx: BrainEngine, ids: readonly number[]): Promise<Set<number>> {
  const all = new Set<number>();
  for (let at = 0; at < ids.length; at += 100) {
    const rows = (await tx.executeRaw<Raw>(`SELECT p.id, p.source_id, p.slug, p.frontmatter::text AS frontmatter, p.compiled_truth, p.timeline, p.body_storage, p.body_generation, p.body_bytes, true AS private, true AS may_open
      FROM pages p WHERE p.id = ANY($1::int[]) AND NOT ${openPage('p')} AND ${mayOpen()}`, [ids.slice(at, at + 100)])).filter(p => !saysPrivate(p));
    await wholeTexts(tx, rows);
    for (const p of rows.filter(isMadeFrom)) all.add(n(p.id));
  }
  return all;
}
/** Whether the page says itself that it's private, and not only another one that it was made from. */
function saysPrivate(p: Raw): boolean {
  const said: unknown = JSON.parse(fieldsOf(p));
  return !isPlainObject(said) || isPrivacyPrivatePage({ frontmatter: said });
}
const fieldsOf = (row: Raw) => exactNumbers(s(row.frontmatter) || '{}');
const isPlainObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);

/** These pages as they would be sent now, but for `open`: who may read their source isn't asked. */
export async function readPages(tx: Reader, seen: Survey, ids: number[]): Promise<Raw[]> {
  noteSchemaVersion(tx, LATEST_VERSION);
  return ids.length ? pages(tx, seen, ids, new Set(), await resolveReadEligibility({ engine: tx }), nothingSent()) : [];
}

/** The facts on this page, and whether everybody who may read it gets them. */
export async function factsOn(tx: Reader, page: { source: string; slug: string }): Promise<Array<{ id: number; text: string; subject: string; open: boolean; private: boolean; ended: boolean }>> {
  noteSchemaVersion(tx, LATEST_VERSION);
  return (await tx.executeRaw<Raw>(`SELECT f.id, f.fact, f.entity_slug, ${openFact(await resolveReadEligibility({ engine: tx }))} AS open, f.visibility, f.expired_at IS NOT NULL AS ended FROM facts f WHERE (f.source_id, f.source_markdown_slug) = ($1, $2)`, [page.source, page.slug]))
    .map(f => ({ id: n(f.id), text: s(f.fact), subject: s(f.entity_slug), open: f.open === true, private: f.visibility !== 'world', ended: f.ended === true }));
}

/** The pages of these names, and whether everybody who may read its source reads each. `hidden` is one that nobody gets, the owner included. */
export interface Named { id: number; source: string; slug: string; deleted: boolean; hidden: boolean; open: boolean }
export async function pagesNamed(tx: Reader, names: ReadonlyArray<{ source: string; slug: string }>): Promise<Named[]> {
  noteSchemaVersion(tx, LATEST_VERSION);
  return (await tx.executeRaw<Raw>(`SELECT p.id, p.source_id, p.slug, p.deleted_at IS NOT NULL AS deleted, NOT ${pageShown(await resolveReadEligibility({ engine: tx }))} AS hidden, ${openPage('p')} AS open
    FROM unnest($1::text[], $2::text[]) AS n(source_id, slug) JOIN pages p ON (p.source_id, p.slug) = (n.source_id, n.slug)`, [names.map(x => x.source), names.map(x => x.slug)]))
    .map(p => ({ id: n(p.id), source: s(p.source_id), slug: s(p.slug), deleted: p.deleted === true, hidden: p.hidden === true, open: p.open === true }));
}
/** Those of these facts that everybody who may read their source gets. */
export async function openFacts(tx: Reader, ids: number[]): Promise<number[]> {
  noteSchemaVersion(tx, LATEST_VERSION);
  return (await tx.executeRaw<Raw>(`SELECT f.id::text AS id FROM facts f WHERE f.id = ANY($1::bigint[]) AND ${openFact(await resolveReadEligibility({ engine: tx }))}`, [ids])).map(f => n(f.id));
}
/** The `reason` of a version whose page was deleted, on the Rust engine. */
export const DELETED = 'deleted';

/** What the page said before, each with a hash of its text, and whether whoever may read the page gets it. `deleted`: the page was deleted with it. */
export async function versionsOf(tx: Reader, page: number): Promise<Array<{ id: number; at: string; text: string; open: boolean; deleted: boolean }>> {
  noteSchemaVersion(tx, LATEST_VERSION);
  return (await tx.executeRaw<Raw>(`SELECT v.id, v.is_deleted, ${time('v.snapshot_at')} AS at, md5(COALESCE(v.compiled_truth, '') || E'\\n' || COALESCE(v.timeline, '')) AS text, ${openVersion()} AS open FROM page_versions v WHERE v.page_id = $1 ORDER BY v.id`, [page]))
    .map(v => ({ id: n(v.id), at: s(v.at), text: s(v.text), open: v.open === true, deleted: v.is_deleted === true }));
}

/** Where each of these pages is in the repository that its source keeps, and what Git has there. */
async function committed(own: OwnCheckouts, rows: Raw[]): Promise<Map<number, { path: string; how: string; text?: string }>> {
  const all = new Map<number, { path: string; how: string; text?: string }>();
  for (const { source, root } of own.checkouts) {
    const its = rows.filter(p => p.source_id === source && !p.deleted_at).map(p => ({ id: n(p.id), slug: s(p.slug), at: own.pages.get(n(p.id)) }));
    const blobs = await readBlobs(root, its.flatMap(p => p.at?.blob ?? []));
    if (!blobs) throw opError('storage_error', `Git couldn't read committed files of ${root}.`, `Run git -C ${root} fsck, then the command again.`);
    for (const { id, slug, at } of its) {
      if (!at) throw opError('internal_error', `The page ${source}/${slug} wasn't there when its files were looked at.`, 'Run the command again.');
      all.set(id, { path: at.path, how: at.how, ...(at.blob ? { text: blobs.get(at.blob.oid)!.toString('utf8') } : {}) });
    }
  }
  return all;
}

async function pages(tx: Reader, seen: Survey, ids: number[], closed: ReadonlySet<string>, policy: ReadEligibility, sent: Sent): Promise<Raw[]> {
  const read = (sql: string) => tx.executeRaw<Raw>(sql, [ids]);
  // The other side has one word for a page nobody finds: deleted. When it really was, if it was, is in `kept`.
  const rows = await read(`SELECT p.id, p.source_id, p.slug, p.type, p.title, p.compiled_truth, p.timeline, p.frontmatter::text AS frontmatter, p.content_hash, p.knowledge_revision::text AS revision,
      p.trust_tier, ${time(`COALESCE(p.deleted_at, CASE WHEN NOT ${pageShown(policy)} THEN p.updated_at END)`)} AS deleted_at, ${time('p.created_at')} AS created_at, ${time('p.updated_at')} AS updated_at, NOT ${pageShown(policy)} AS hidden, p.body_storage, p.body_generation, p.body_bytes, NOT ${openPage('p')} AS private, ${mayOpen()} AS may_open,
      (to_jsonb(p) - ARRAY['compiled_truth', 'timeline', 'search_vector'])::text AS row FROM pages p WHERE p.id = ANY($1::int[]) ORDER BY p.id`);
  await wholeTexts(tx, rows);
  // The other side works out itself what is closed with the page it was made from, and opens it with that one again. So it gets no mark, and is cut as an open page is.
  const madeFrom = new Set(rows.filter(isMadeFrom).map(p => n(p.id)));
  for (const p of rows) if (madeFrom.has(n(p.id))) p.private = false;
  const isOpen = new Map(rows.map(p => [n(p.id), p.private !== true && !closed.has(s(p.source_id))]));
  for (const p of rows) Object.assign(p, await withoutForgotten(tx, p));
  const tags = group(await read(`SELECT page_id, tag FROM tags WHERE page_id = ANY($1::int[]) ORDER BY page_id, tag`), 'page_id');
  const names = group(await read(`WITH RECURSIVE was AS (
      SELECT p.id, p.source_id, h.old_slug AS slug FROM pages p JOIN slug_rename_history h ON (h.source_id, h.new_slug) = (p.source_id, p.slug) WHERE p.id = ANY($1::int[])
      UNION SELECT w.id, w.source_id, h.old_slug FROM was w JOIN slug_rename_history h ON (h.source_id, h.new_slug) = (w.source_id, w.slug)
        WHERE NOT EXISTS (SELECT 1 FROM pages o WHERE (o.source_id, o.slug) = (w.source_id, w.slug)))
    SELECT id, slug, true AS moved FROM was
    UNION SELECT p.id, a.alias_slug, false FROM pages p JOIN slug_aliases a ON (a.source_id, a.canonical_slug) = (p.source_id, p.slug) WHERE p.id = ANY($1::int[])
    UNION SELECT p.id, a.alias_norm, false FROM pages p JOIN page_aliases a ON (a.source_id, a.slug) = (p.source_id, p.slug) WHERE p.id = ANY($1::int[]) ORDER BY 1, 3, 2`), 'id');
  const chunks = group(await read(`SELECT cc.page_id, cc.chunk_text, cc.chunk_source, ${safeChunksFilter('p')} AS sealed, ${servedTextProjectionFilter('p')} AS served, p.slug, p.source_id, (to_jsonb(cc) - ARRAY['chunk_text', 'search_vector', 'embedding_image', 'embedding_multimodal', '${seen.column.name}'])::text AS row,
      CASE WHEN cc.model IS NULL OR lower(regexp_replace(cc.model, '^.*[:/]', '')) = lower(regexp_replace('${seen.column.model.replaceAll("'", "''")}', '^.*[:/]', ''))
        THEN encode(vector_send(cc.${quoted(seen.column.name)}::vector), 'hex') END AS embedding
    FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE cc.page_id = ANY($1::int[]) AND ${chunkGenerationFilter('p', 'cc')} ORDER BY cc.page_id, cc.chunk_index, cc.id`), 'page_id');
  const versions = group(await read(`SELECT v.id, v.page_id, v.knowledge_revision::text AS revision, v.title, v.type, v.frontmatter::text AS frontmatter, v.content_hash, ${time('v.snapshot_at')} AS at, v.change_reason, v.is_deleted,
      v.compiled_truth, v.timeline, v.body_storage, v.body_generation, v.body_bytes, NOT ${openVersion()} AS private, ${seen.closedVersion ?? 'false'} AS closed, v.successor_pruned,
      (to_jsonb(v) - ARRAY['compiled_truth', 'timeline'] || CASE WHEN v.timeline IS NULL THEN '{"timeline": null}' ELSE '{}' END::jsonb)::text AS row FROM page_versions v WHERE v.page_id = ANY($1::int[]) ORDER BY v.page_id, v.id`), 'page_id');
  const links = group(await read(`SELECT l.id, l.from_page_id, l.to_page_id, l.link_type, l.context, l.link_source, l.link_kind, l.origin_page_id, ${time('l.created_at')} AS created_at, l.assertion_tense,
      p.source_id AS from_source_id, p.slug AS from_slug, o.source_id AS to_source_id, o.slug AS to_slug, ${openLinkSql('l')} AS open, to_jsonb(l)::text AS row
    FROM links l JOIN pages p ON p.id = l.from_page_id JOIN pages o ON o.id = l.to_page_id WHERE l.from_page_id = ANY($1::int[]) ORDER BY l.from_page_id, l.id`), 'from_page_id');
  const entries = group(await read(`SELECT t.id, t.page_id, t.date::text AS date, t.source, t.summary, t.detail, t.event_page_id, ${time('t.created_at')} AS created_at, to_jsonb(t)::text AS row,
      (${privateTimelineEventFilterFragment('t')}${ownerOnlyTimelineAllowedSql('t')} AND ${projectionEligibleSql('timeline_entries', 't', policy)}) AS open, (${projectionEligibleSql('timeline_entries', 't', policy)}) AS shown FROM timeline_entries t WHERE t.page_id = ANY($1::int[]) ORDER BY t.page_id, t.id`), 'page_id');
  const takes = group(await read(`SELECT t.id, t.page_id, t.row_num, t.claim, t.kind, t.holder, t.weight, t.active, ${time('t.created_at')} AS created_at, t.since_date, t.until_date, (to_jsonb(t) - 'embedding')::text AS row,
      (SELECT r.id FROM takes r WHERE (r.page_id, r.row_num) = (t.page_id, t.superseded_by)) AS replaced_by, (t.holder = 'world'${ownerOnlyTakeAllowedSql('t')} AND ${projectionEligibleSql('takes', 't', policy)}) AS open, (${projectionEligibleSql('takes', 't', policy)}) AS shown FROM takes t WHERE t.page_id = ANY($1::int[]) ORDER BY t.page_id, t.id`), 'page_id');
  const beside = new Map(ids.map(id => [id, {} as Record<string, string[]>]));
  const keep = (page: unknown, table: string, row: unknown) => { const its = beside.get(n(page)); if (its) (its[table] ??= []).push(s(row)); };
  for (const [table, on] of Object.entries(KEPT_WITH_PAGE)) {
    if (!seen.rows.has(table)) continue;
    for (const r of await read(`SELECT p.id, to_jsonb(t)::text AS row FROM pages p JOIN ${table} t ON ${on.page} WHERE p.id = ANY($1::int[]) ORDER BY 1, 2`)) keep(r.id, table, r.row);
  }
  for (const [table, on] of Object.entries(WITH_ROW)) {
    if (!seen.rows.has(table)) continue;
    for (const [of, page] of Object.entries(ROWS_OF_PAGE)) {
      for (const r of await read(`SELECT ${page} AS id, to_jsonb(t)::text AS row FROM ${of} r JOIN ${table} t ON t.${on.table} = '${of}' AND t.${on.id} = r.id::text WHERE ${page} = ANY($1::int[]) ORDER BY 1, 2`)) keep(r.id, table, r.row);
    }
  }
  // What others may see of each link's text. Asked for all these pages together: one question for each page would be most of what a copy asks.
  const said = new Map<Raw, string>();
  const allLinks = [...links.values()].flat();
  for (let at = 0; at < allLinks.length; at += LINKS_AT_ONCE) {
    const some = allLinks.slice(at, at + LINKS_AT_ONCE);
    const shown = await worldLinkContexts(tx, true, some as Array<Raw & { context: string }>, l => ({ from: { sourceId: s(l.from_source_id), slug: s(l.from_slug) }, to: { sourceId: s(l.to_source_id), slug: s(l.to_slug) }, linkType: s(l.link_type) }));
    for (const [i, l] of some.entries()) said.set(l, s(shown[i]?.context));
  }
  const files = seen.own ? await committed(seen.own, rows) : undefined;
  const all: Raw[] = [];
  for (const p of rows) {
    const id = n(p.id), own = files?.get(id);
    const everybody = isOpen.get(id) === true;
    const isMadeFrom = madeFrom.has(id);
    if (p.hidden) sent.hidden_pages++; else if (p.private || isMadeFrom) sent.private_pages++;
    const [truth, timeline] = [s(p.compiled_truth), s(p.timeline)];
    const passages = (chunks.get(id) ?? []).map((c): Raw & { shown: string } => ({ ...c, shown: c.served === true ? s(c.chunk_text) : '' }));
    // Search in Postgres shows nobody a passage of an older text.
    sent.hidden_passages += passages.filter(c => c.served !== true).length;
    // It leaves out of a passage what this reader may not see and the rows of forgotten claims, and shows everybody none that was cut before private rows were taken out first.
    const left = new Map((await dropHeldFenceRows(tx, passages.filter(c => c.served === true && (!everybody || c.sealed === true)).map(c => ({ slug: s(c.slug), source_id: s(c.source_id), chunk_text: c.shown, of: c })), false, everybody)).map(c => [c.of, s(c.chunk_text)]));
    for (const c of passages) {
      const shown = left.get(c) ?? '';
      if (shown === c.shown) continue;
      c.shown = shown;
      sent.hidden_passages++;
    }
    const vectors: Array<[number, string]> = [];
    for (const [i, c] of passages.entries()) {
      const numbers = s(c.embedding).slice(8);
      if (!numbers || !c.shown) continue;
      if (/^(?:[08]0000000)+$/.test(numbers)) sent.zero_embeddings++;
      else vectors.push([i, numbers]);
    }
    const its = [];
    const older = versions.get(id) ?? [];
    for (const [i, v] of older.entries()) {
      let text: { truth: string; timeline: string } = { truth: s(v.compiled_truth), timeline: s(v.timeline) };
      if (v.body_storage === 'segmented') {
        const [whole] = await pieces(tx, [{ page: id, generation: n(v.body_generation), bytes: n(v.body_bytes) }]);
        if (whole) text = whole; else sent.missing_version_texts++;
      }
      if (v.closed === true) {
        sent.hidden_versions++;
        keep(id, 'page_versions', v.row);
        keep(id, 'page_version_texts', JSON.stringify({ id: n(v.id), ...text }));
        continue;
      }
      if (v.private) sent.private_versions++;
      const open = await openText(tx, p, text.truth, text.timeline);
      // Why it was replaced says something about the next one, so it's as private as that. The whole row is in `kept`.
      // That the page was deleted then is what the Rust engine knows by this word: what comes after can be another page.
      const reason = v.is_deleted === true ? DELETED : older[i + 1]?.closed === true || (everybody && !v.private && (v.successor_pruned === true || older[i + 1]?.private === true)) ? null : v.change_reason;
      its.push([n(v.id), v.private === true, { ...filled({ revision: v.revision, title: v.title, kind: v.type, content_hash: v.content_hash, at: v.at, reason, ...text, open }), frontmatter: fieldsOf(v), kept: kept(v.row) }]);
    }
    // What Postgres would show only the owner on a page others may read says so, for the day they may read this one.
    const forOwner = (row: Raw, isOpen: boolean) => ({ ...kept(row.row), ...(isOpen ? {} : { private: true }) });
    // The other side shows a link to whoever reads its page. One that only text for the owner states stays beside an open page.
    const stated = (links.get(id) ?? []).filter(l => {
      if (!everybody || l.open === true) return true;
      sent.hidden_links++;
      keep(id, 'links', l.row);
      return false;
    });
    const edges: Raw[] = stated.map(l => (everybody ? { ...l, context: said.get(l) ?? '' } : { ...l, for_owner: l.open !== true || said.get(l) !== s(l.context) }));
    // The other side hides an entry only with its page. What Postgres shows nobody else, such as one from a private meeting or somebody's own take, stays beside an open page, where only the owner sees it. So does what it shows nobody at all.
    const mayGo = (table: string, row: Raw) => {
      if (row.shown === true && (!everybody || row.open === true)) return true;
      if (table === 'takes') sent.hidden_takes++; else sent.hidden_entries++;
      keep(id, table, row.row);
      return false;
    };
    const dated = (entries.get(id) ?? []).filter(t => mayGo('timeline_entries', t));
    const claims = (takes.get(id) ?? []).filter(t => mayGo('takes', t));
    const filed = p.deleted_at || own?.how === 'in_git' ? undefined : await fileOf(tx, p, (tags.get(id) ?? []).map(t => s(t.tag)), new Set(claims.filter(t => t.open === true).map(t => n(t.row_num))));
    all.push({
      id, open: everybody && !isMadeFrom && !p.deleted_at, private: p.private === true, ...(isMadeFrom ? { made_from: true } : {}),
      page: { ...filled({ source: p.source_id, slug: p.slug, kind: p.type, title: p.title, content_hash: p.content_hash, revision: p.revision, trust: p.trust_tier, deleted_at: p.deleted_at, created_at: p.created_at, updated_at: p.updated_at }),
        other_names: (names.get(id) ?? []).map(o => ({ slug: s(o.slug), moved: o.moved === true })), frontmatter: fieldsOf(p), kept: kept(p.row, beside.get(id)) },
      // Git would get it without its private rows, and after the way back a sync of that file would end those facts. So the file waits in its folder as it is.
      ...(own ? { own: own.how === 'page' && filed && !filed.isAll && seen.own!.pages.get(id)?.waits ? { ...own, how: 'beside' } : own } : {}),
      ...filed?.made,
      body: filled({ truth, timeline, open: await openText(tx, p, truth, timeline) }),
      chunks: passages.map(c => ({ ...filled({ text: c.shown, source: c.chunk_source }), kept: kept(c.row, c.shown === s(c.chunk_text) ? undefined : { chunk_text: [s(c.chunk_text)] }) })),
      vectors: vectors.length ? Object.fromEntries(Object.keys(seen.columns).map(name => [name, vectors])) : {},
      versions: its,
      links: edges.map(l => [n(l.id), { ...filled({ to: n(l.to_page_id), kind: l.link_type, context: l.context, source: l.link_source, form: l.link_kind, created_at: l.created_at, past: l.assertion_tense === 'past', origin: n(l.origin_page_id) }), kept: forOwner(l, l.for_owner !== true) }]),
      entries: dated.map(t => [n(t.id), { ...filled({ date: t.date, source: t.source, summary: t.summary, detail: t.detail, created_at: t.created_at, event_page: n(t.event_page_id) }), kept: forOwner(t, t.open === true) }]),
      takes: claims.map(t => [n(t.id), { ...filled({ claim: t.claim, kind: t.kind, holder: t.holder, active: t.active, created_at: t.created_at, since: t.since_date, until: t.until_date, replaced_by: n(t.replaced_by) }), weight: n(t.weight), kept: forOwner(t, t.open === true) }]),
    });
  }
  return all;
}

/** Facts and pages share their numbers on the other side, so the first fact comes after the last page. `after` is the last fact that is there already. */
async function* facts(tx: Reader, seen: Survey, after: number, closed: ReadonlySet<string>, policy: ReadEligibility, sent: Sent, only?: number[]): AsyncGenerator<string> {
  if (!seen.rows.has('facts') || only?.length === 0) return;
  const all = await tx.executeRaw<{ id: string; shown: boolean }>(`SELECT f.id::text AS id, ${factShown(policy)} AS shown FROM facts f ORDER BY f.id`);
  const ids = all.map(f => f.id);
  // The other side shows a fact's text only together with the one that took its place. So one that Postgres shows nobody names none here, and none names it.
  const hidden = new Set(all.filter(f => f.shown !== true).map(f => f.id));
  const there = new Set(ids);
  const number = (id: unknown) => (there.has(s(id)) ? seen.factsAfter + n(id) : 0);
  const left = only?.map(String) ?? ids.filter(id => n(id) > after);
  for (let at = 0; at < left.length; at += FACTS_AT_ONCE) {
    const batch = left.slice(at, at + FACTS_AT_ONCE);
    const beside = new Map<string, Record<string, string[]>>();
    for (const [table, on] of Object.entries(WITH_ROW)) {
      if (!seen.rows.has(table)) continue;
      for (const r of await tx.executeRaw<Raw>(`SELECT t.${on.id} AS id, to_jsonb(t)::text AS row FROM ${table} t WHERE t.${on.table} = 'facts' AND t.${on.id} = ANY($1::text[]) ORDER BY 1, 2`, [batch])) {
        const its = beside.get(s(r.id)) ?? {};
        beside.set(s(r.id), its);
        (its[table] ??= []).push(s(r.row));
      }
    }
    for (const f of await tx.executeRaw<Raw>(`SELECT f.id::text AS id, f.source_id, f.entity_slug, f.source_markdown_slug, f.fact, f.kind, f.visibility, f.confidence, f.trust_tier, f.row_num,
        ${day('f.valid_from')} AS valid_from, ${day('f.valid_until')} AS valid_until, f.superseded_by::text AS superseded_by, ${time('f.created_at')} AS created_at, ${time('f.expired_at')} AS expired_at,
        (SELECT p.id FROM pages p WHERE (p.source_id, p.slug) = (f.source_id, f.source_markdown_slug)) AS page, (SELECT p.id FROM pages p WHERE (p.source_id, p.slug) = (f.source_id, f.entity_slug)) AS about,
        ${openFact(policy)} AS open, (to_jsonb(f) - 'embedding')::text AS row FROM facts f WHERE f.id = ANY($1::bigint[]) ORDER BY f.id`, [batch])) {
      const open = f.open === true;
      const alone = hidden.has(s(f.id)) || hidden.has(s(f.superseded_by));
      if (hidden.has(s(f.id))) sent.hidden_facts++; else if (!open) sent.private_facts++;
      yield `${JSON.stringify({ fact: { id: number(f.id), open: open && !closed.has(s(f.source_id)), fact: { ...filled({
        source: f.source_id, page: n(f.page), about: n(f.about), subject: f.entity_slug, on: f.source_markdown_slug, text: f.fact, kind: f.kind, visibility: open ? 'world' : 'private', trust: f.trust_tier,
        valid_from: f.valid_from, valid_until: f.valid_until, superseded_by: alone ? 0 : number(f.superseded_by), created_at: f.created_at, expired_at: f.expired_at, in_file: f.row_num != null,
      }), confidence: n(f.confidence), kept: kept(f.row, beside.get(s(f.id))) } } })}\n`;
    }
  }
}
