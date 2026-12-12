/**
 * Upgrade matrix (GBRA-224 W2): what must survive an upgrade, and what an
 * older binary must not change.
 *
 * A content snapshot holds the canonical fields of every page, fact and
 * source: slugs and source ids, the content hash, title, type, frontmatter,
 * provenance columns and deletion state. Timestamps, ids, vectors and derived
 * bookkeeping are left out, so a migration that adds columns or re-chunks
 * pages still compares equal. A catalog snapshot holds the schema objects
 * (columns, indexes, constraints, triggers, functions, views) and the schema
 * version, for the mixed-version probe.
 *
 * Only columns present on both sides are compared; a canonical column the
 * upgrade dropped is itself a difference.
 */

import { createHash } from 'node:crypto';

type Row = Record<string, unknown>;
export interface TableSpec { table: string; key: string[]; columns: string[]; flags?: Record<string, string> }

/** Canonical fields per table. flags are NULL-ness tests reported as booleans (deletion and supersession state). */
export const CANONICAL: TableSpec[] = [
  {
    table: 'pages', key: ['source_id', 'slug'],
    columns: ['source_id', 'slug', 'type', 'page_kind', 'title', 'content_hash', 'frontmatter', 'source_kind', 'source_uri', 'ingested_via', 'source_path'],
    flags: { deleted: 'deleted_at' },
  },
  {
    table: 'facts', key: ['source_id', 'entity_slug', 'fact', 'row_num'],
    columns: ['source_id', 'entity_slug', 'fact', 'row_num', 'kind', 'visibility', 'notability', 'context', 'source', 'source_session', 'confidence', 'valid_from', 'valid_until',
      'source_markdown_slug', 'attributed_to', 'claim_metric', 'claim_value', 'claim_unit', 'claim_period'],
    flags: { expired: 'expired_at', superseded: 'superseded_by' },
  },
  { table: 'sources', key: ['id'], columns: ['id', 'name', 'archived'] },
  { table: 'timeline_entries', key: [], columns: ['date', 'source', 'summary', 'detail'] },
];

export const CATALOG_QUERIES: Record<string, string> = {
  columns: "SELECT table_name || '.' || column_name AS k, data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') AS v FROM information_schema.columns WHERE table_schema = current_schema()",
  indexes: "SELECT indexname AS k, indexdef AS v FROM pg_indexes WHERE schemaname = current_schema()",
  constraints: "SELECT conrelid::regclass::text || '.' || conname AS k, pg_get_constraintdef(oid) AS v FROM pg_constraint WHERE connamespace = current_schema()::regnamespace",
  triggers: "SELECT tgrelid::regclass::text || '.' || tgname AS k, pg_get_triggerdef(oid) AS v FROM pg_trigger WHERE NOT tgisinternal",
  functions: "SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS k, md5(coalesce(p.prosrc, '')) AS v FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = current_schema()",
  views: "SELECT table_name AS k, md5(coalesce(view_definition, '')) AS v FROM information_schema.views WHERE table_schema = current_schema()",
  schema_version: "SELECT key AS k, value AS v FROM config WHERE key = 'version'",
};

export interface Snapshot {
  content: Record<string, { columns: string[]; rows: Record<string, unknown>[] }>;
  catalog?: Record<string, Record<string, string>>;
}

export type Query = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

function canon(v: unknown, isJsonb = false): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (isJsonb && typeof v === 'string' && /^[[{]/.test(v)) { try { return canon(JSON.parse(v)); } catch { return v; } }
  if (Array.isArray(v)) return v.map(item => canon(item));
  if (typeof v === 'object') return Object.fromEntries(Object.keys(v as object).sort().map(k => [k, canon((v as Record<string, unknown>)[k])]));
  if (typeof v === 'number') return Number.isInteger(v) ? v : Math.round(v * 1e6) / 1e6;
  return v;
}

async function columnsOf(query: Query, table: string) {
  return new Set((await query('SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1', [table])).map(r => String(r.column_name)));
}

function groupBy(rows: Row[], key: (row: Row) => string) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const k = key(row);
    const group = groups.get(k);
    if (group) group.push(row);
    else groups.set(k, [row]);
  }
  return groups;
}

async function hashBodies(query: Query, pages: Row[], present: Set<string>) {
  let segments = new Map<string, Row[]>();
  let missing: string | undefined;
  if (pages.some(p => p.body_storage === 'segmented')) {
    if (!present.has('body_generation') || !present.has('body_bytes') || !present.has('id')) missing = 'page_metadata';
    else if (!(await columnsOf(query, 'page_body_manifest')).size) missing = 'page_body_manifest';
    else if (!(await columnsOf(query, 'page_segment_texts')).size) missing = 'page_segment_texts';
    else {
      const rows = await query(`SELECT m.page_id, m.seq, m.region, m.byte_start::text AS byte_start, m.byte_len,
          encode(t.body, 'hex') AS body_hex, octet_length(t.body) AS actual_bytes
        FROM page_body_manifest m JOIN pages p ON p.id = m.page_id
        LEFT JOIN page_segment_texts t ON t.source_id = m.source_id AND t.sha256 = m.sha256
        WHERE p.body_storage = 'segmented' AND m.staging_id IS NULL
          AND m.gen_from <= p.body_generation AND (m.gen_to IS NULL OR m.gen_to > p.body_generation)
        ORDER BY m.page_id, m.seq ASC`);
      segments = groupBy(rows, row => String(row.page_id));
    }
  }
  for (const page of pages) {
    const truth = createHash('sha256'), timeline = createHash('sha256');
    page.body_integrity = 'ok';
    if (page.body_storage !== 'segmented') {
      truth.update(String(page.compiled_truth ?? ''), 'utf8');
      timeline.update(String(page.timeline ?? ''), 'utf8');
    } else if (missing) {
      page.body_integrity = `corrupt:missing_${missing}`;
    } else {
      let offset = 0;
      for (const segment of segments.get(String(page.id)) ?? []) {
        const len = Number(segment.byte_len);
        const problem = segment.body_hex == null ? 'missing_segment'
          : !Number.isSafeInteger(len) || len <= 0 || Number(segment.actual_bytes) !== len ? 'byte_len'
          : segment.byte_start == null || Number(segment.byte_start) !== offset ? 'tiling'
          : segment.region !== 'truth' && segment.region !== 'timeline' ? 'region' : null;
        if (problem) {
          page.body_integrity = `corrupt:${problem}_seq_${segment.seq}`;
          break;
        }
        (segment.region === 'truth' ? truth : timeline).update(Buffer.from(String(segment.body_hex), 'hex'));
        offset += len;
      }
      if (page.body_integrity === 'ok' && (page.body_bytes == null || offset !== Number(page.body_bytes))) {
        page.body_integrity = `corrupt:covered_${offset}_expected_${page.body_bytes}`;
      }
    }
    page.truth_sha256 = truth.digest('hex');
    page.timeline_sha256 = timeline.digest('hex');
  }
}

async function snapshotTimeline(query: Query, present: Set<string>, spec: TableSpec) {
  const event = present.has('event_page_id');
  const projection = [
    'p.source_id AS source_id', 'p.slug AS page_slug',
    ...spec.columns.filter(c => present.has(c)).map(c => c === 'date' ? 'te.date::text AS date' : `te.${c}`),
    ...(event ? ['ep.source_id AS event_source_id', 'ep.slug AS event_slug'] : []),
  ];
  const columns = projection.map(expr => expr.split(/ AS |\./).at(-1)!);
  const rows = await query(`SELECT ${projection.join(', ')} FROM timeline_entries te JOIN pages p ON p.id = te.page_id
    ${event ? 'LEFT JOIN pages ep ON ep.id = te.event_page_id' : ''}`);
  rows.sort((a, b) => rowKey(spec, a, columns).localeCompare(rowKey(spec, b, columns)));
  return { columns, rows };
}

export async function takeSnapshot(query: Query, opts: { catalog: boolean }): Promise<Snapshot> {
  const content: Snapshot['content'] = {};
  for (const spec of CANONICAL) {
    const present = await columnsOf(query, spec.table);
    if (present.size === 0) continue;
    if (spec.table === 'timeline_entries') {
      if (content.pages) content.timeline_entries = await snapshotTimeline(query, present, spec);
      continue;
    }
    const cols = spec.columns.filter(c => present.has(c));
    const flags = Object.entries(spec.flags ?? {}).filter(([, col]) => present.has(col));
    const bodies = spec.table === 'pages' && (present.has('compiled_truth') || present.has('timeline') || present.has('body_storage'));
    const extra = bodies ? ['id', 'compiled_truth', 'timeline', 'body_storage', 'body_bytes'].filter(c => present.has(c)) : [];
    const select = [...[...cols, ...extra].map(c => '"' + c + '"'), ...flags.map(([name, col]) => '("' + col + '" IS NOT NULL) AS "' + name + '"')].join(', ');
    const raw = await query('SELECT ' + select + ' FROM "' + spec.table + '"');
    const columns = [...cols, ...flags.map(([name]) => name)];
    if (bodies) {
      await hashBodies(query, raw, present);
      columns.push('truth_sha256', 'timeline_sha256', 'body_integrity');
    }
    const rows = raw.map(r => Object.fromEntries(columns.map(k => [k, canon(r[k], k === 'frontmatter')])));
    rows.sort((a, b) => rowKey(spec, a, columns).localeCompare(rowKey(spec, b, columns)));
    content[spec.table] = { columns, rows };
  }
  if (!opts.catalog) return { content };
  const catalog: Record<string, Record<string, string>> = {};
  for (const [name, sql] of Object.entries(CATALOG_QUERIES)) {
    catalog[name] = Object.fromEntries((await query(sql)).map(r => [String(r.k), String(r.v)]).sort(([a], [b]) => a.localeCompare(b)));
  }
  return { content, catalog };
}

function rowKey(spec: TableSpec, row: Row, shared: string[]): string {
  let key = spec.key.filter(k => shared.includes(k));
  if (spec.table === 'facts') {
    const hasSlug = shared.includes('source_markdown_slug');
    if (!shared.includes('row_num') || row.row_num == null || (hasSlug && row.source_markdown_slug == null)) key = [];
    else if (hasSlug) key = ['source_id', 'source_markdown_slug', 'row_num'].filter(k => shared.includes(k));
  }
  if (!key.length) return 'exact:' + JSON.stringify(shared.map(k => row[k] ?? null));
  return JSON.stringify(key.map(k => row[k] ?? null));
}

export interface Difference { kind: 'row_missing' | 'row_added' | 'field_changed' | 'column_dropped' | 'table_dropped' | 'catalog_changed'; where: string; detail: string }

/** Differences in canonical content between two snapshots (before and after). */
export function diffContent(before: Snapshot, after: Snapshot, opts: { allowAdded?: (table: string, row: Record<string, unknown>) => boolean } = {}): Difference[] {
  const out: Difference[] = [];
  for (const spec of CANONICAL) {
    const a = before.content[spec.table], b = after.content[spec.table];
    if (!a) continue;
    if (!b) { out.push({ kind: 'table_dropped', where: spec.table, detail: 'table missing after' }); continue; }
    for (const c of a.columns) if (!b.columns.includes(c)) out.push({ kind: 'column_dropped', where: spec.table + '.' + c, detail: 'canonical column missing after' });
    const shared = a.columns.filter(c => b.columns.includes(c));
    const key = (r: Row) => rowKey(spec, r, shared);
    const ai = groupBy(a.rows, key), bi = groupBy(b.rows, key);
    for (const k of new Set([...ai.keys(), ...bi.keys()])) {
      const left = ai.get(k) ?? [], right = bi.get(k) ?? [];
      const where = `${spec.table} ${k}`;
      const corrupt = spec.table === 'pages' && [...left, ...right].find(r => r.body_integrity && r.body_integrity !== 'ok');
      if (corrupt) out.push({ kind: 'field_changed', where: `${where} body_integrity`, detail: String(corrupt.body_integrity) });
      if (left.length === 1 && right.length === 1) {
        for (const c of shared) {
          if (c === 'body_integrity' && corrupt) continue;
          const x = JSON.stringify(left[0]![c] ?? null), y = JSON.stringify(right[0]![c] ?? null);
          if (x !== y) out.push({ kind: 'field_changed', where: where + ' ' + c, detail: x.slice(0, 160) + ' -> ' + y.slice(0, 160) });
        }
        continue;
      }
      const fingerprint = (row: Row) => JSON.stringify(shared.map(c => row[c] ?? null));
      const unmatched = groupBy(left, fingerprint);
      for (const row of right) {
        if (unmatched.get(fingerprint(row))?.pop()) continue;
        if (!opts.allowAdded?.(spec.table, row)) out.push({ kind: 'row_added', where, detail: 'row absent before, present after' });
      }
      for (const rows of unmatched.values()) {
        for (const _ of rows) out.push({ kind: 'row_missing', where, detail: 'row present before, missing after' });
      }
    }
  }
  return out;
}

export function diffCatalog(before: Snapshot, after: Snapshot): Difference[] {
  const out: Difference[] = [];
  const a = before.catalog ?? {}, b = after.catalog ?? {};
  for (const name of Object.keys(CATALOG_QUERIES)) {
    const x = a[name] ?? {}, y = b[name] ?? {};
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (x[k] !== y[k]) out.push({ kind: 'catalog_changed', where: name + ' ' + k, detail: (x[k] ?? '(absent)').slice(0, 160) + ' -> ' + (y[k] ?? '(absent)').slice(0, 160) });
    }
  }
  return out;
}
