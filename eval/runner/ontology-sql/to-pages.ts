/**
 * Deterministic exporter from a dataset's database to gbrain pages (preregistration, "gbrain loading").
 *
 * One Markdown page per table (its columns, declared types, primary and foreign keys and the dataset's own
 * descriptions, the same text the control arms get in their prompt), one page per saved analysis (its name,
 * description and SQL), and one typed `references` link per declared foreign key between table pages. No model runs
 * and no column value is read, so the pages hold only what the database declares and the dataset documents. The same
 * database and schema always produce the same bytes: tables, columns and links are sorted and nothing time-dependent
 * is written.
 *
 * Import uses gbrain's shipped features only, the way an operator loads documentation:
 *
 *   - each page is written as a `<slug>.md` file and imported with gbrain's file import (`importFromFile`, what
 *     `gbrain import` calls), so pages carry the operator's trust tier and read without the quoting gbrain applies to
 *     untrusted text. Paid runs embed at import and search as shipped (see `GbrainSearch`); the CI slice is
 *     keyword-only (`noEmbed`);
 *   - links are added with the engine's `addLink` (type `references`, source `manual`). gbrain's markdown `## Links`
 *     fence would be the file-native form, but at the pinned release it drops link types the active schema pack does
 *     not declare, and the default pack declares no `references` type.
 *
 * `introspectSchema` reads the declared catalog only (SQLite PRAGMA table_info and foreign_key_list, Postgres
 * pg_catalog, MySQL information_schema), never table contents.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertEmbedded } from '../import-embedded.ts';
import { openSqliteReadOnly, serverClient } from './sql.ts';
import type { Dialect, OsqlDatabase, SavedAnalysis, TableDescription } from './types.ts';

export interface ColumnInfo { name: string; type: string; not_null: boolean; primary_key: boolean }
export interface ForeignKey { columns: string[]; ref_table: string; ref_columns: string[] }
export interface TableInfo { name: string; columns: ColumnInfo[]; foreign_keys: ForeignKey[] }
export interface SchemaModel { db_id: string; dialect: Dialect; tables: TableInfo[] }

export interface ExportedPage { slug: string; kind: 'table' | 'analysis'; title: string; content: string }
export interface ExportedLink { from: string; to: string; type: 'references'; context: string }
export interface PageExport { db_id: string; pages: ExportedPage[]; links: ExportedLink[] }

export const LINK_TYPE = 'references';
const DIALECT_NAME: Record<Dialect, string> = { sqlite: 'SQLite', postgres: 'Postgres', mysql: 'MySQL' };

/** gbrain's slug shape: lower-case letters and digits in hyphen-joined words. */
export function slugPart(text: string): string {
  return text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'unnamed';
}

/** One slug per name under `prefix`, in sorted name order; a collision gets `-2`, `-3` in that order. */
function assignSlugs(prefix: string, names: readonly string[]): Map<string, string> {
  const taken = new Set<string>();
  const out = new Map<string, string>();
  for (const name of [...names].sort()) {
    const base = `${prefix}/${slugPart(name)}`;
    let slug = base;
    for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
    taken.add(slug);
    out.set(name, slug);
  }
  return out;
}

const cellText = (text: string) => text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
const frontmatter = (title: string) => `---\ntype: concept\ntitle: ${JSON.stringify(title)}\n---\n`;

/** The dataset's description of a table, matched by exact name, then case-insensitively (BIRD's CSV names vary in case). */
function describe(descriptions: Record<string, TableDescription>, table: string): TableDescription | undefined {
  return descriptions[table] ?? Object.entries(descriptions).find(([name]) => name.toLowerCase() === table.toLowerCase())?.[1];
}

function columnDescription(d: TableDescription | undefined, column: string): string {
  if (!d) return '';
  return d.columns[column] ?? Object.entries(d.columns).find(([name]) => name.toLowerCase() === column.toLowerCase())?.[1] ?? '';
}

function tablePage(db: OsqlDatabase, table: TableInfo, slugs: Map<string, string>): string {
  const d = describe(db.descriptions, table.name);
  const fkByColumn = new Map<string, string>();
  for (const fk of table.foreign_keys) fk.columns.forEach((c, i) => fkByColumn.set(c, `foreign key to ${fk.ref_table}.${fk.ref_columns[i] ?? '?'}`));
  const rows = table.columns.map(c => {
    const keys = [c.primary_key ? 'primary key' : '', fkByColumn.get(c.name) ?? ''].filter(Boolean).join('; ');
    return `| ${cellText(c.name)} | ${cellText(c.type || 'untyped')}${c.not_null ? ' not null' : ''} | ${cellText(keys)} | ${cellText(columnDescription(d, c.name))} |`;
  });
  const fks = table.foreign_keys.map(fk => `- (${fk.columns.join(', ')}) references ${fk.ref_table} (${fk.ref_columns.join(', ')}), page ${slugs.get(fk.ref_table) ?? 'not exported'}`);
  return [
    frontmatter(table.name),
    `# ${table.name}`,
    '',
    `Table ` + '`' + `${table.name}` + '`' + ` in the ${db.db_id} database (${DIALECT_NAME[db.dialect]}).`,
    ...(d?.description ? ['', d.description.trim()] : []),
    '',
    '## Columns',
    '',
    '| Column | Type | Key | Description |',
    '|---|---|---|---|',
    ...rows,
    ...(fks.length ? ['', '## Foreign keys', '', ...fks] : []),
    '',
  ].join('\n');
}

function analysisPage(db: OsqlDatabase, analysis: SavedAnalysis): string {
  return [
    frontmatter(analysis.name),
    `# ${analysis.name}`,
    '',
    `A saved analysis for the ${db.db_id} database (${DIALECT_NAME[db.dialect]}).`,
    '',
    analysis.description.trim(),
    '',
    '```sql',
    analysis.sql.trim(),
    '```',
    '',
  ].join('\n');
}

/** Pages and links for one database, sorted by slug; byte-identical for the same input. */
export function exportPages(db: OsqlDatabase, schema: SchemaModel): PageExport {
  const tableSlugs = assignSlugs('tables', schema.tables.map(t => t.name));
  const analysisSlugs = assignSlugs('analyses', db.analyses.map(a => a.name));
  const tables = [...schema.tables].sort((a, b) => (tableSlugs.get(a.name)! < tableSlugs.get(b.name)! ? -1 : 1));
  const pages: ExportedPage[] = [
    ...tables.map(t => ({ slug: tableSlugs.get(t.name)!, kind: 'table' as const, title: t.name, content: tablePage(db, t, tableSlugs) })),
    ...db.analyses.map(a => ({ slug: analysisSlugs.get(a.name)!, kind: 'analysis' as const, title: a.name, content: analysisPage(db, a) })),
  ].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const seen = new Set<string>();
  const links: ExportedLink[] = [];
  for (const t of tables) {
    for (const fk of t.foreign_keys) {
      const to = tableSlugs.get(fk.ref_table);
      if (!to) continue;
      const link = { from: tableSlugs.get(t.name)!, to, type: LINK_TYPE, context: `${t.name} (${fk.columns.join(', ')}) references ${fk.ref_table} (${fk.ref_columns.join(', ')})` } as const;
      const key = `${link.from}\0${link.to}\0${link.context}`;
      if (!seen.has(key)) { seen.add(key); links.push(link); }
    }
  }
  links.sort((a, b) => (`${a.from}\0${a.to}\0${a.context}` < `${b.from}\0${b.to}\0${b.context}` ? -1 : 1));
  return { db_id: db.db_id, pages, links };
}

/** Write every page to `<dir>/<slug>.md`. */
export function writeExport(exp: PageExport, dir: string): void {
  for (const page of exp.pages) {
    const path = join(dir, `${page.slug}.md`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, page.content);
  }
}

// ─── Catalog reads ─────────────────────────────────────────────────────

function sqliteSchema(db: OsqlDatabase): SchemaModel {
  const conn = openSqliteReadOnly(db.dsn);
  try {
    const names = (conn.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name);
    const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
    const tables = names.map(name => {
      const columns = (conn.query(`PRAGMA table_info(${quote(name)})`).all() as Array<{ name: string; type: string; notnull: number; pk: number }>)
        .map(c => ({ name: c.name, type: c.type, not_null: c.notnull === 1, primary_key: c.pk > 0 }));
      const raw = conn.query(`PRAGMA foreign_key_list(${quote(name)})`).all() as Array<{ id: number; seq: number; table: string; from: string; to: string | null }>;
      const ids = [...new Set(raw.map(r => r.id))].sort((a, b) => a - b);
      const foreign_keys = ids.map(id => {
        const parts = raw.filter(r => r.id === id).sort((a, b) => a.seq - b.seq);
        const refTable = names.find(n => n.toLowerCase() === parts[0]!.table.toLowerCase()) ?? parts[0]!.table;
        // A key that names no target columns references the target's primary key.
        const implicit = parts.some(p => p.to === null)
          ? (conn.query(`PRAGMA table_info(${quote(refTable)})`).all() as Array<{ name: string; pk: number }>).filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk).map(c => c.name)
          : [];
        return { columns: parts.map(p => p.from), ref_table: refTable, ref_columns: parts.map((p, i) => p.to ?? implicit[i] ?? '?') };
      });
      return { name, columns, foreign_keys };
    });
    return { db_id: db.db_id, dialect: 'sqlite', tables };
  } finally {
    conn.close();
  }
}

type Row = Record<string, unknown>;
const str = (v: unknown) => String(v ?? '');

async function postgresSchema(db: OsqlDatabase): Promise<SchemaModel> {
  const client = serverClient(db.dsn);
  try {
    const qualified = (schema: string, table: string) => (schema === 'public' ? table : `${schema}.${table}`);
    const columns = await client.unsafe(`SELECT c.table_schema, c.table_name, c.column_name, c.data_type, c.is_nullable
      FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE t.table_type = 'BASE TABLE' AND c.table_schema NOT IN ('pg_catalog', 'information_schema')
      ORDER BY c.table_schema, c.table_name, c.ordinal_position`) as Row[];
    const constraints = await client.unsafe(`SELECT n.nspname AS schema, c.relname AS table_name, con.contype::text AS kind, con.conname,
      array_to_string(array(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord), ',') AS cols,
      fn.nspname AS ref_schema, fc.relname AS ref_table,
      array_to_string(array(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.ord), ',') AS ref_cols
      FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_class fc ON fc.oid = con.confrelid LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
      WHERE con.contype IN ('p', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      ORDER BY 1, 2, 4`) as Row[];
    return assemble(db, columns.map(r => ({ table: qualified(str(r.table_schema), str(r.table_name)), name: str(r.column_name), type: str(r.data_type), not_null: r.is_nullable === 'NO' })),
      constraints.map(r => ({ table: qualified(str(r.schema), str(r.table_name)), kind: r.kind === 'p' ? 'p' : 'f', name: str(r.conname), cols: str(r.cols).split(','),
        ref_table: r.ref_table ? qualified(str(r.ref_schema), str(r.ref_table)) : '', ref_cols: str(r.ref_cols).split(',').filter(Boolean) })));
  } finally {
    await client.close({ timeout: 1 }).catch(() => {});
  }
}

async function mysqlSchema(db: OsqlDatabase): Promise<SchemaModel> {
  const client = serverClient(db.dsn);
  try {
    const columns = await client.unsafe(`SELECT c.TABLE_NAME AS table_name, c.COLUMN_NAME AS column_name, c.COLUMN_TYPE AS column_type, c.IS_NULLABLE AS is_nullable
      FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
      WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE' ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`) as Row[];
    const keys = await client.unsafe(`SELECT TABLE_NAME AS table_name, CONSTRAINT_NAME AS conname, COLUMN_NAME AS column_name, REFERENCED_TABLE_NAME AS ref_table, REFERENCED_COLUMN_NAME AS ref_column
      FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND (CONSTRAINT_NAME = 'PRIMARY' OR REFERENCED_TABLE_NAME IS NOT NULL)
      ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`) as Row[];
    const grouped = new Map<string, { table: string; kind: 'p' | 'f'; name: string; cols: string[]; ref_table: string; ref_cols: string[] }>();
    for (const k of keys) {
      const id = `${str(k.table_name)}\0${str(k.conname)}`;
      const g = grouped.get(id) ?? { table: str(k.table_name), kind: k.conname === 'PRIMARY' ? 'p' as const : 'f' as const, name: str(k.conname), cols: [], ref_table: str(k.ref_table), ref_cols: [] };
      g.cols.push(str(k.column_name));
      if (k.ref_column) g.ref_cols.push(str(k.ref_column));
      grouped.set(id, g);
    }
    return assemble(db, columns.map(r => ({ table: str(r.table_name), name: str(r.column_name), type: str(r.column_type), not_null: r.is_nullable === 'NO' })), [...grouped.values()]);
  } finally {
    await client.close({ timeout: 1 }).catch(() => {});
  }
}

function assemble(db: OsqlDatabase, columns: Array<{ table: string; name: string; type: string; not_null: boolean }>,
  constraints: Array<{ table: string; kind: 'p' | 'f'; name: string; cols: string[]; ref_table: string; ref_cols: string[] }>): SchemaModel {
  const names = [...new Set(columns.map(c => c.table))].sort();
  const tables = names.map(name => {
    const pk = new Set(constraints.filter(c => c.table === name && c.kind === 'p').flatMap(c => c.cols));
    return {
      name,
      columns: columns.filter(c => c.table === name).map(c => ({ name: c.name, type: c.type, not_null: c.not_null, primary_key: pk.has(c.name) })),
      foreign_keys: constraints.filter(c => c.table === name && c.kind === 'f').map(c => ({ columns: c.cols, ref_table: c.ref_table, ref_columns: c.ref_cols })),
    };
  });
  return { db_id: db.db_id, dialect: db.dialect, tables };
}

/** The declared catalog of a database: tables, columns, types and keys, never row values. */
export async function introspectSchema(db: OsqlDatabase): Promise<SchemaModel> {
  if (db.dialect === 'sqlite') return sqliteSchema(db);
  return db.dialect === 'postgres' ? postgresSchema(db) : mysqlSchema(db);
}

// ─── gbrain import ─────────────────────────────────────────────────────

/**
 * How gbrain searches the exported pages.
 *
 *   keyword-only  the CI slice: gbrain gets no provider, pages import without embeddings, and search runs on keywords
 *                 with the reranker off. Nothing can reach a provider.
 *   shipped       paid runs: gbrain's shipped search, with its default embedder and reranker (Voyage) reached through
 *                 the run's metering proxy. gbrain gets the proxy's Voyage base URL and the run's `gbrain` proxy token,
 *                 never the real key, which the proxy holds. Query expansion stays off.
 */
export type GbrainSearch =
  | { kind: 'keyword-only' }
  | { kind: 'shipped'; proxyUrl: string; voyageBaseUrl: string; voyageKey: string };

/** What gbrain was configured to search with, read back from gbrain after the load; recorded in the receipt. */
export interface GbrainSearchRecord {
  kind: GbrainSearch['kind'];
  embedding_model: string | null;
  embedding_dimensions: number | null;
  /** The search mode gbrain resolved, with its reranker and expansion settings after any override. */
  mode: string;
  reranker_enabled: boolean;
  reranker_model: string | null;
  expansion: boolean;
  /** Where gbrain sends Voyage requests; the metering proxy's loopback URL in a shipped load. */
  voyage_base_url: string | null;
}

/** A shipped load that would let gbrain reach Voyage other than through the run's metering proxy. */
export class GbrainNotMetered extends Error {
  readonly code = 'GBRAIN_NOT_METERED';
  constructor(readonly what: string) {
    super(`GBRAIN_NOT_METERED: ${what}`);
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const PROXY_TOKEN = /^mpwp-gbrain-[0-9a-f]+$/;

/** Refuse a shipped search whose Voyage route is not the metering proxy on a loopback host with a gbrain proxy token. */
export function checkMeteredSearch(search: Extract<GbrainSearch, { kind: 'shipped' }>): void {
  let proxy: URL;
  try { proxy = new URL(search.proxyUrl); } catch { throw new GbrainNotMetered(`the metering proxy URL ${JSON.stringify(search.proxyUrl)} does not parse`); }
  if (!LOOPBACK_HOSTS.has(proxy.hostname)) throw new GbrainNotMetered(`the metering proxy must listen on a loopback host (got ${proxy.host})`);
  if (!search.voyageBaseUrl.startsWith(`${proxy.origin}/`)) throw new GbrainNotMetered(`gbrain's Voyage base URL must be the metering proxy at ${proxy.origin} (got ${search.voyageBaseUrl.replace(/\/\/[^@/]*@/, '//')})`);
  if (!PROXY_TOKEN.test(search.voyageKey)) throw new GbrainNotMetered('gbrain\'s Voyage key must be the run\'s gbrain proxy token, never a provider key');
}

/** A PGLite brain holding one database's pages. */
export interface LoadedBrain {
  engine: import('gbrain/pglite-engine').PGLiteEngine;
  slugs: string[];
  /** Pages gbrain did not import, with its reason; empty on a clean load. */
  skipped: Array<{ slug: string; reason: string }>;
  search: GbrainSearchRecord;
  close(): Promise<void>;
}

/**
 * Import an export into a fresh in-memory PGLite brain: pages through gbrain's file import, then the typed links.
 * A keyword-only load configures no provider. A shipped load points gbrain's gateway at the metering proxy before the
 * engine opens, checks after the engine opens that gbrain still routes Voyage there with only the proxy token, and
 * then imports with embeddings; a page gbrain could not embed fails the load.
 */
export async function loadIntoGbrain(exp: PageExport, search: GbrainSearch = { kind: 'keyword-only' }): Promise<LoadedBrain> {
  const [{ PGLiteEngine }, { importFromFile }, gateway, defaults, mode] = await Promise.all([
    import('gbrain/pglite-engine'), import('gbrain/import-file'), import('gbrain/ai/gateway'),
    import('../../../node_modules/gbrain/src/core/ai/defaults.ts'), import('../../../node_modules/gbrain/src/core/search/mode.ts'),
  ]);
  if (search.kind === 'shipped') {
    checkMeteredSearch(search);
    gateway.configureGateway({
      embedding_model: defaults.DEFAULT_EMBEDDING_MODEL,
      embedding_dimensions: defaults.DEFAULT_EMBEDDING_DIMENSIONS,
      base_urls: { voyage: search.voyageBaseUrl },
      env: { VOYAGE_API_KEY: search.voyageKey },
    });
  }
  const dir = mkdtempSync(join(tmpdir(), 'osql-pages-'));
  const engine = new PGLiteEngine();
  try {
    writeExport(exp, dir);
    await engine.connect({});
    await engine.initSchema();
    let voyageBaseUrl: string | null = null;
    if (search.kind === 'shipped') {
      const live = gateway.requireConfig();
      voyageBaseUrl = live.base_urls?.voyage ?? null;
      const keys = Object.entries(live.env ?? {}).filter(([, v]) => typeof v === 'string' && v.length > 0).map(([k]) => k);
      if (voyageBaseUrl !== search.voyageBaseUrl) throw new GbrainNotMetered(`gbrain's live Voyage base URL changed after the engine opened (now ${voyageBaseUrl ?? 'unset'})`);
      if (keys.join() !== 'VOYAGE_API_KEY' || live.env?.VOYAGE_API_KEY !== search.voyageKey) throw new GbrainNotMetered(`gbrain's gateway holds provider keys other than the gbrain proxy token (${keys.join(', ') || 'none'})`);
      await engine.setConfig('search.expansion', 'false');
    } else {
      await engine.setConfig('search.mode', 'balanced');
      await engine.setConfig('search.reranker.enabled', 'false');
    }
    const skipped: LoadedBrain['skipped'] = [];
    for (const page of exp.pages) {
      const result = await importFromFile(engine, join(dir, `${page.slug}.md`), `${page.slug}.md`, { noEmbed: search.kind === 'keyword-only' });
      if (result.status !== 'imported') skipped.push({ slug: page.slug, reason: result.error ?? result.status });
      else if (search.kind === 'shipped') assertEmbedded(result, page.slug);
    }
    for (const link of exp.links) await engine.addLink(link.from, link.to, link.context, link.type, 'manual');
    const knobs = mode.resolveSearchMode(await mode.loadSearchModeConfig(engine));
    return {
      engine, slugs: exp.pages.map(p => p.slug), skipped,
      search: {
        kind: search.kind,
        embedding_model: search.kind === 'shipped' ? gateway.getEmbeddingModel() : null,
        embedding_dimensions: search.kind === 'shipped' ? gateway.getEmbeddingDimensions() : null,
        mode: knobs.resolved_mode,
        reranker_enabled: knobs.reranker_enabled,
        reranker_model: knobs.reranker_enabled ? knobs.reranker_model : null,
        expansion: knobs.expansion,
        voyage_base_url: voyageBaseUrl,
      },
      async close() { await Promise.race([engine.disconnect(), new Promise(r => setTimeout(r, 5_000))]); },
    };
  } catch (error) {
    await engine.disconnect().catch(() => {});
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
