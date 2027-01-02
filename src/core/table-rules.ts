/**
 * The rules of GBrain's main tables in the database: the primary key, the number and time defaults, NOT NULL and the links
 * to other tables. A table that was copied and swapped by hand (`CREATE TABLE x AS SELECT ...`) keeps its rows and loses all
 * of them, and nothing fails: a new row then gets no number, so no save can find it again to change or remove it, and
 * the rows of a deleted page stay. `lostTableRules` reads the catalog; `repairTableRules` gives a table its rules back, one
 * transaction per table, and deletes nothing (only an ordered purge does, set-aside.ts): a row that cannot stay goes into `gbrain_repair.set_aside` with the reason.
 * `gbrain doctor` names what is lost (`table_rules`), `gbrain repair table-rules` repairs it, and `initSchema` (so every
 * upgrade) does it by itself through `repairTableRulesOnInit`.
 */
import type { BrainEngine } from './engine.ts';
import { redactConnectionInfo } from './audit/redact-connection-info.ts';
import { resolveSchemaLockTimeoutMs } from './postgres-engine/schema-lock-timeout.ts';
import { nameSetAsidePages, openSetAside } from './set-aside.ts';
import { unkeyedTimelinePages, unkeyedTimelineRowsTakenOut, type UnkeyedTimelineRow } from './timeline-extract.ts';

interface MainTable {
  /** Column to parent table and what deleting the parent does. */
  links: Readonly<Record<string, readonly [parent: string, onDelete: 'CASCADE' | 'SET NULL']>>;
  /** NOT NULL columns the database fills, with the default. */
  defaults: Readonly<Record<string, string>>;
  /** NOT NULL columns every writer fills. */
  required: readonly string[];
}

/** Parents before children, and page_versions before timeline_entries, which reads them by number. Each has a numbered `id` as its primary key. test/table-rules.test.ts compares this with a fresh brain on both engines. */
export const MAIN_TABLES: Readonly<Record<string, MainTable>> = {
  pages: { links: { source_id: ['sources', 'CASCADE'] }, required: ['slug', 'type', 'title'],
    defaults: { source_id: "'default'", page_kind: "'markdown'", frontmatter: "'{}'", created_at: 'now()', updated_at: 'now()', generation: '1', knowledge_revision: 'gen_random_uuid()', trust_tier: "'unknown'", body_storage: "'inline'", body_generation: '0' } },
  content_chunks: { links: { page_id: ['pages', 'CASCADE'] }, required: ['page_id', 'chunk_index', 'chunk_text'], defaults: { chunk_source: "'compiled_truth'", modality: "'text'", created_at: 'now()' } },
  links: { links: { from_page_id: ['pages', 'CASCADE'], to_page_id: ['pages', 'CASCADE'], origin_page_id: ['pages', 'SET NULL'] }, required: ['from_page_id', 'to_page_id'], defaults: { link_type: "''", context: "''", created_at: 'now()' } },
  tags: { links: { page_id: ['pages', 'CASCADE'] }, required: ['page_id', 'tag'], defaults: {} },
  raw_data: { links: { page_id: ['pages', 'CASCADE'] }, required: ['page_id', 'source', 'data'], defaults: { fetched_at: 'now()' } },
  page_versions: { links: { page_id: ['pages', 'CASCADE'] }, required: ['page_id'], defaults: { frontmatter: "'{}'", snapshot_at: 'now()', body_storage: "'inline'" } },
  timeline_entries: { links: { page_id: ['pages', 'CASCADE'], event_page_id: ['pages', 'CASCADE'] }, required: ['page_id', 'date', 'summary'], defaults: { source: "''", detail: "''", created_at: 'now()', trust_tier: "'unknown'" } },
  files: { links: { source_id: ['sources', 'CASCADE'], page_id: ['pages', 'SET NULL'] }, required: ['filename', 'storage_path', 'content_hash'], defaults: { source_id: "'default'", metadata: "'{}'", created_at: 'now()' } },
  facts: { links: { source_id: ['sources', 'CASCADE'], superseded_by: ['facts', 'SET NULL'] }, required: ['fact', 'source'],
    defaults: { source_id: "'default'", kind: "'fact'", visibility: "'private'", notability: "'medium'", confidence: '1.0', created_at: 'now()', trust_tier: "'unknown'" } },
  takes: { links: { page_id: ['pages', 'CASCADE'] }, required: ['page_id', 'row_num', 'claim', 'kind', 'holder'], defaults: { weight: '0.5', active: 'true', created_at: 'now()', updated_at: 'now()', trust_tier: "'unknown'" } },
};

/** Places that name a row by table and number without a link, so a new number must lie above every number they hold. */
const NAMED_BY_NUMBER: ReadonlyArray<readonly [table: string, id: string, kind: string]> = [
  ['derivation_inputs', 'input_id', 'input_table'], ['derivation_inputs', 'derived_id', 'derived_table'], ['needs_rederive', 'derived_id', 'derived_table'],
  ['owner_only_marks', 'row_id', 'row_table'], ['trust_proposals', 'target_id', 'target_table'], ['trust_proposals', 'related_id', 'related_table'],
  ['write_gate_receipts', 'target_id', 'target_table'], ['learning_items', 'target_id', 'target_table'],
];

/** Number columns of any table that hold an `id` of this one, by name; the links in MAIN_TABLES are read beside them. */
const NAMED_BY_COLUMN: Readonly<Record<string, string>> = {
  pages: '(^|_)page_id$', content_chunks: '(^|_)chunk_id$', timeline_entries: '(^|_)entry_id$', page_versions: '(^|_)version_id$', files: '(^|_)file_id$',
  facts: '(^|_)facts?(_cursor)?_id$|^consolidated_into$', takes: '(^|_)take_id$', links: '(^|_)link_id$', tags: '(^|_)tag_id$', raw_data: '(^|_)raw_data_id$',
};
const EVIDENCE_KIND: Readonly<Record<string, string>> = { timeline_entries: 'timeline', facts: 'fact', takes: 'take' };
/** Above this an integer number runs out; a larger value in a column of that name is not a number of ours. */
const LAST_INTEGER = 2_000_000_000;

export type TableRule = 'key' | 'default' | 'not_null' | 'link';
export interface LostTableRule { table: string; rule: TableRule; column: string; parent?: string }

const EXPECTED: readonly LostTableRule[] = Object.entries(MAIN_TABLES).flatMap(([table, t]): LostTableRule[] => [
  { table, rule: 'key', column: 'id' }, { table, rule: 'default', column: 'id' }, { table, rule: 'not_null', column: 'id' },
  ...Object.keys(t.defaults).flatMap(column => [{ table, rule: 'default' as const, column }, { table, rule: 'not_null' as const, column }]),
  ...t.required.map(column => ({ table, rule: 'not_null' as const, column })),
  ...Object.entries(t.links).map(([column, [parent]]) => ({ table, rule: 'link' as const, column, parent })),
]);

/** The rules a main table should have and the live table lacks. A table or column that is missing altogether is another check's finding. */
export async function lostTableRules(engine: Pick<BrainEngine, 'executeRaw'>): Promise<LostTableRule[]> {
  const rows = await engine.executeRaw<{ n: number }>(`SELECT w.n FROM jsonb_to_recordset($1::text::jsonb) AS w(n integer, "table" text, rule text, "column" text, parent text)
      JOIN pg_class c ON c.oid = to_regclass(w."table") AND c.relkind = 'r'
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = w."column" AND NOT a.attisdropped
    WHERE CASE w.rule
      WHEN 'key' THEN NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p')
      WHEN 'default' THEN NOT a.atthasdef AND a.attidentity = ''
      WHEN 'not_null' THEN NOT a.attnotnull
      ELSE NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.conkey = ARRAY[a.attnum] AND k.confrelid = to_regclass(w.parent)) END
    ORDER BY w.n`, [JSON.stringify(EXPECTED.map((rule, n) => ({ n, ...rule })))]);
  return rows.map(row => EXPECTED[Number(row.n)]!);
}

export type TableRulesRefusal = 'not_owner' | 'unusual_triggers' | 'unusual_id_type' | 'duplicate_ids' | 'empty_columns' | 'pages_of_missing_sources' | 'parent_without_key' | 'numbers_exhausted' | 'rows_held_back';
export interface TableRulesResult {
  table: string;
  status: 'repaired' | 'whole' | 'refused';
  reason?: TableRulesRefusal;
  /** What the refusal counted (rows, columns or triggers). */
  detail?: string;
  rows_before?: number;
  rows_after?: number;
  /** Rows that got a number. */
  numbered?: number;
  /** Rows moved to gbrain_repair.set_aside, by reason. */
  set_aside?: Partial<Record<'missing_parent' | 'taken_out_of_page', number>>;
  /** Rows of other tables that belonged to those rows and left with them, by table; they are in gbrain_repair.set_aside too. */
  went_along?: Record<string, number>;
  /** References to a missing row that were emptied, as deleting that row would have done; the old number is in gbrain_repair.set_aside. */
  links_emptied?: number;
}

/** A time nobody knows. Not for a page, a version, a fact or a take: an old time could get those pruned or lose against an older one, and a row without one was saved after the swap, so it gets the time of the repair. */
const UNKNOWN_TIME = "'1970-01-01 00:00:00+00'";
const REPAIR_TIME_TABLES: ReadonlySet<string> = new Set(['pages', 'page_versions', 'facts', 'takes']);

/** What a row whose column lost its default gets there, as SQL. Undefined where a main table has no default. */
export function lostValue(table: string, column: string): string | undefined {
  const expression = Object.hasOwn(MAIN_TABLES, table) ? MAIN_TABLES[table]!.defaults[column] : undefined;
  return expression === 'now()' && !REPAIR_TIME_TABLES.has(table) ? UNKNOWN_TIME : expression;
}

const one = async <T>(tx: BrainEngine, sql: string, params?: unknown[]): Promise<T> => (await tx.executeRaw<T>(sql, params))[0]!;
const count = async (tx: BrainEngine, sql: string, params?: unknown[]) => Number((await one<{ n: number | string }>(tx, sql, params)).n);

/** The first number for a row without one: above every number the table, its sequence, its children and the places that name a row by number ever used, with a gap that keeps the new ones recognizable. */
async function firstNewNumber(tx: BrainEngine, table: string, sequence: string | null): Promise<number> {
  const asked = [`SELECT max(id)::numeric AS n FROM ${table}`];
  if (sequence) asked.push(`SELECT last_value::numeric AS n FROM ${sequence}`);
  for (const [child, { links }] of Object.entries(MAIN_TABLES)) for (const [column, [parent]] of Object.entries(links)) if (parent === table) asked.push(`SELECT max(${column})::numeric AS n FROM ${child}`);
  const columns = await tx.executeRaw<{ holder: string; name: string }>(`SELECT c.oid::regclass::text AS holder, quote_ident(a.attname) AS name FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
    WHERE c.relkind = 'r' AND pg_table_is_visible(c.oid) AND has_table_privilege(c.oid, 'SELECT') AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid IN ('int4'::regtype, 'int8'::regtype) AND a.attname ~ $1`, [NAMED_BY_COLUMN[table]]);
  for (const { holder, name } of columns) asked.push(`SELECT max(${name})::numeric AS n FROM ${holder} WHERE ${name} <= ${LAST_INTEGER}`);
  const named = await tx.executeRaw<{ name: string }>('SELECT r AS name FROM unnest($1::text[]) AS r WHERE to_regclass(r) IS NOT NULL', [[...new Set(NAMED_BY_NUMBER.map(([name]) => name)), 'question_evidence', 'kept_page_rows', 'gbrain_repair.set_aside']]);
  const exists = new Set(named.map(row => row.name));
  for (const [place, id, kind] of NAMED_BY_NUMBER) if (exists.has(place)) asked.push(`SELECT max(CASE WHEN ${id}::text ~ '^[0-9]{1,18}$' THEN ${id}::text::numeric END) AS n FROM ${place} WHERE ${kind} = '${table}'`);
  if (exists.has('question_evidence') && EVIDENCE_KIND[table]) asked.push(`SELECT max(item_id)::numeric AS n FROM question_evidence WHERE kind = '${EVIDENCE_KIND[table]}'`);
  if (exists.has('kept_page_rows')) asked.push(`SELECT max(CASE WHEN data->>'id' ~ '^[0-9]{1,18}$' THEN (data->>'id')::numeric END) AS n FROM kept_page_rows WHERE tbl = '${table}'`);
  if (exists.has('gbrain_repair.set_aside')) asked.push(`SELECT max((row_data->>'id')::numeric) AS n FROM gbrain_repair.set_aside WHERE table_name = '${table}'`);
  const { top } = await one<{ top: string | null }>(tx, `SELECT max(n)::text AS top FROM (${asked.join(' UNION ALL ')}) u`);
  return (Math.floor(Number(top ?? 0) / 1_000_000) + 2) * 1_000_000 + 1;
}

/**
 * Moving a row away makes Postgres delete or empty what points to it in other tables. Copy that into gbrain_repair.set_aside
 * first: a row that goes as it was (not chunk_fts, the search index of a chunk), of an emptied reference only its numbers,
 * because its row stays and a later purge must not leave a second copy of its text here.
 */
async function keepWhatGoesAlong(tx: BrainEngine, table: string, where: string): Promise<{ along: Record<string, number>; emptied: number }> {
  const links = await tx.executeRaw<{ child: string; parent: string; how: string; columns: string; joined: string; numbers: string }>(`SELECT k.conrelid::regclass::text AS child, k.confrelid::regclass::text AS parent, k.confdeltype::text AS how,
      string_agg(quote_ident(c.attname), ', ' ORDER BY pair.n) AS columns, string_agg(format('child_row.%I = parent_row.%I', c.attname, p.attname), ' AND ') AS joined,
      (SELECT string_agg(format('%L, child_row.%I', a.attname, a.attname), ', ') FROM pg_attribute a WHERE a.attrelid = k.conrelid AND (a.attnum = ANY(k.conkey) OR EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = k.conrelid AND i.indisprimary AND a.attnum = ANY(i.indkey)))) AS numbers
    FROM pg_constraint k CROSS JOIN LATERAL unnest(k.conkey, k.confkey) WITH ORDINALITY AS pair(child, parent, n)
      JOIN pg_attribute c ON c.attrelid = k.conrelid AND c.attnum = pair.child JOIN pg_attribute p ON p.attrelid = k.confrelid AND p.attnum = pair.parent
    WHERE k.contype = 'f' AND k.confdeltype IN ('c', 'n', 'd') AND k.conrelid IS DISTINCT FROM to_regclass('chunk_fts') GROUP BY k.oid, k.conrelid, k.conkey, k.confrelid, k.confdeltype ORDER BY 1, 4`);
  const pointing = (link: { child: string; parent: string; joined: string }) => `FROM ${link.child} child_row WHERE EXISTS (SELECT 1 FROM ${link.parent} parent_row JOIN pg_temp.going g ON g.holder = '${link.parent}' AND g.place = parent_row.ctid WHERE ${link.joined})
    AND NOT EXISTS (SELECT 1 FROM pg_temp.going g WHERE g.holder = '${link.child}' AND g.place = child_row.ctid)`;
  await tx.executeRaw('CREATE TEMP TABLE going (holder text, place tid, PRIMARY KEY (holder, place)) ON COMMIT DROP');
  await tx.executeRaw(`INSERT INTO pg_temp.going SELECT '${table}', ctid FROM ${table} WHERE ${where}`);
  const locked = new Set([table]);
  for (const todo = [table]; todo.length;) {
    const parent = todo.shift()!;
    for (const link of links.filter(l => l.parent === parent)) {
      if (!locked.has(link.child)) { await tx.executeRaw(`LOCK TABLE ${link.child} IN SHARE ROW EXCLUSIVE MODE`); locked.add(link.child); }
      if (link.how === 'c' && await count(tx, `WITH more AS (INSERT INTO pg_temp.going SELECT '${link.child}', child_row.ctid ${pointing(link)} RETURNING 1) SELECT count(*) AS n FROM more`)) todo.push(link.child);
    }
  }
  const along: Record<string, number> = {};
  let emptied = 0;
  for (const holder of locked) {
    if (holder !== table) {
      const n = await count(tx, `WITH kept AS (INSERT INTO gbrain_repair.set_aside (table_name, why, row_data) SELECT '${holder}', 'went_with: ${table}', to_jsonb(child_row) FROM ${holder} child_row JOIN pg_temp.going g ON g.holder = '${holder}' AND g.place = child_row.ctid RETURNING 1) SELECT count(*) AS n FROM kept`);
      if (n) along[holder] = n;
    }
    for (const link of links.filter(l => l.parent === holder && l.how !== 'c'))
      emptied += await count(tx, `WITH kept AS (INSERT INTO gbrain_repair.set_aside (table_name, why, row_data) SELECT '${link.child}', 'emptied: ${link.columns}', jsonb_build_object(${link.numbers}) ${pointing(link)} RETURNING 1) SELECT count(*) AS n FROM kept`);
  }
  return { along, emptied };
}

async function repairTable(tx: BrainEngine, table: string, takenOut: TakenOut | null): Promise<TableRulesResult> {
  const { links, defaults, required } = MAIN_TABLES[table]!;
  const refuse = (reason: TableRulesRefusal, detail?: string): TableRulesResult => ({ table, status: 'refused', reason, ...(detail ? { detail } : {}) });
  await tx.executeRaw(`LOCK TABLE ${table === 'pages' ? 'pages' : `pages, ${table}`} IN SHARE ROW EXCLUSIVE MODE`);
  const lost = (await lostTableRules(tx)).filter(rule => rule.table === table);
  if (!lost.length) return { table, status: 'whole' };
  const has = (rule: TableRule, column: string) => lost.some(l => l.rule === rule && l.column === column);
  if (await rowsHeldBack(tx, table)) return refuse('rows_held_back');

  const seen = await one<{ owner: string; owned: boolean; id_type: string; odd: string | null; sequence: string | null }>(tx, `SELECT quote_ident(pg_get_userbyid(c.relowner)) AS owner, pg_has_role(current_user, c.relowner, 'USAGE') AS owned,
      (SELECT format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid = c.oid AND attname = 'id') AS id_type,
      (SELECT string_agg(tgname, ', ' ORDER BY tgname) FROM pg_trigger WHERE tgrelid = c.oid AND NOT tgisinternal AND tgenabled <> 'O') AS odd,
      coalesce(pg_get_serial_sequence($1, 'id'), to_regclass($2)::text) AS sequence
    FROM pg_class c WHERE c.oid = to_regclass($1)`, [table, `${table}_id_seq`]);
  if (!seen.owned) return refuse('not_owner');
  if (seen.odd) return refuse('unusual_triggers', seen.odd);
  if (seen.id_type !== 'integer' && seen.id_type !== 'bigint') return refuse('unusual_id_type', seen.id_type);
  for (const { column, parent } of lost.filter(l => l.rule === 'link')) {
    if (!await count(tx, `SELECT count(*) AS n FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attname = 'id' WHERE i.indrelid = to_regclass($1) AND i.indisunique AND i.indpred IS NULL AND i.indnkeyatts = 1 AND i.indkey[0] = a.attnum`, [parent]) && parent !== table) return refuse('parent_without_key', `${column}: ${parent}`);
  }
  const empty: string[] = [];
  for (const column of required) if (has('not_null', column)) {
    const n = await count(tx, `SELECT count(*) AS n FROM ${table} WHERE ${column} IS NULL`);
    if (n) empty.push(`${column} (${n})`);
  }
  if (empty.length) return refuse('empty_columns', empty.join(', '));
  if (has('key', 'id')) {
    const n = await count(tx, `SELECT count(*) AS n FROM (SELECT id FROM ${table} WHERE id IS NOT NULL GROUP BY id HAVING count(*) > 1) d`);
    if (n) return refuse('duplicate_ids', String(n));
  }
  const danglingSql = (column: string, parent: string) => `${table}.${column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${parent} parent_row WHERE parent_row.id = ${table}.${column})`;
  const lostLinks = lost.filter(l => l.rule === 'link').map(l => ({ column: l.column, parent: l.parent!, onDelete: links[l.column]![1], dangling: danglingSql(l.column, l.parent!) }));
  const cascade = lostLinks.filter(l => l.onDelete === 'CASCADE').map(l => l.dangling).join(' OR ');
  const missingParent = cascade ? await count(tx, `SELECT count(*) AS n FROM ${table} WHERE ${cascade}`) : 0;
  if (table === 'pages' && missingParent) return refuse('pages_of_missing_sources', String(missingParent));
  const unnumbered = has('not_null', 'id') ? await count(tx, `SELECT count(*) AS n FROM ${table} WHERE id IS NULL`) : 0;
  const rowsBefore = await count(tx, `SELECT count(*) AS n FROM ${table}`);

  await tx.executeRaw(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  const setAside: NonNullable<TableRulesResult['set_aside']> = {};
  const keep = `INSERT INTO gbrain_repair.set_aside (table_name, why, row_data) SELECT '${table}'`;
  let wentAlong: Record<string, number> = {};
  let linksEmptied = 0;
  if (missingParent) {
    await openSetAside(tx);
    ({ along: wentAlong, emptied: linksEmptied } = await keepWhatGoesAlong(tx, table, cascade));
    await tx.executeRaw(`WITH gone AS (DELETE FROM ${table} WHERE ${cascade} RETURNING to_jsonb(${table}) AS row_data) ${keep}, 'missing_parent', row_data FROM gone`);
    setAside.missing_parent = missingParent;
  }
  const gone = table === 'timeline_entries' && takenOut && unnumbered ? await takenOut.now(tx) : [];
  if (gone.length) {
    await openSetAside(tx);
    for (let at = 0; at < gone.length; at += 5_000) {
      const moved = await count(tx, `WITH gone AS (DELETE FROM timeline_entries t USING jsonb_to_recordset($1::text::jsonb) AS o(page_id integer, date date, source text, summary text, detail text)
          WHERE t.id IS NULL AND t.event_page_id IS NULL AND t.page_id = o.page_id AND t.date = o.date AND t.source = o.source AND t.summary = o.summary AND t.detail IS NOT DISTINCT FROM o.detail RETURNING to_jsonb(t) AS row_data),
        kept AS (${keep}, 'taken_out_of_page', row_data FROM gone RETURNING 1) SELECT count(*) AS n FROM kept`, [JSON.stringify(gone.slice(at, at + 5_000))]);
      setAside.taken_out_of_page = (setAside.taken_out_of_page ?? 0) + moved;
    }
  }

  let sequence = seen.sequence;
  const newSequence = !sequence;
  if (has('default', 'id') || unnumbered) {
    const first = await firstNewNumber(tx, table, sequence);
    if (seen.id_type === 'integer' && first + unnumbered > LAST_INTEGER) throw new RefusedTable(refuse('numbers_exhausted', String(first)));
    if (!sequence) {
      sequence = `${table}_id_seq`;
      await tx.executeRaw(`CREATE SEQUENCE ${sequence} AS ${seen.id_type}`);
      await tx.executeRaw(`ALTER SEQUENCE ${sequence} OWNER TO ${seen.owner}`);
    }
    await tx.executeRaw(`SELECT setval($1::regclass, $2::bigint, false)`, [sequence, first]);
  }
  const filled = [...(unnumbered ? [['id', `nextval('${sequence}'::regclass)`]] : []),
    ...Object.entries(defaults).filter(([column]) => has('not_null', column)).map(([column]) => [column, lostValue(table, column)!])];
  const numbered = unnumbered ? await count(tx, `SELECT count(*) AS n FROM ${table} WHERE id IS NULL`) : 0;
  if (filled.length) await tx.executeRaw(`UPDATE ${table} SET ${filled.map(([column, value]) => `${column} = coalesce(${column}, ${value})`).join(', ')} WHERE ${filled.map(([column]) => `${column} IS NULL`).join(' OR ')}`);
  for (const link of lostLinks.filter(l => l.onDelete === 'SET NULL')) {
    const n = await count(tx, `SELECT count(*) AS n FROM ${table} WHERE ${link.dangling}`);
    if (!n) continue;
    await openSetAside(tx);
    await tx.executeRaw(`${keep}, 'emptied: ${link.column}', jsonb_build_object('id', id, '${link.column}', ${link.column}) FROM ${table} WHERE ${link.dangling}`);
    await tx.executeRaw(`UPDATE ${table} SET ${link.column} = NULL WHERE ${link.dangling}`);
    linksEmptied += n;
  }
  await tx.executeRaw(`ALTER TABLE ${table} ENABLE TRIGGER USER`);

  const alter = [
    ...(has('default', 'id') ? [`ALTER COLUMN id SET DEFAULT nextval('${sequence}'::regclass)`] : []),
    ...Object.entries(defaults).filter(([column]) => has('default', column)).map(([column, expression]) => `ALTER COLUMN ${column} SET DEFAULT ${expression}`),
    ...lost.filter(l => l.rule === 'not_null').map(l => `ALTER COLUMN ${l.column} SET NOT NULL`),
    ...(has('key', 'id') ? ['ADD PRIMARY KEY (id)'] : []),
  ];
  if (alter.length) await tx.executeRaw(`ALTER TABLE ${table} ${alter.join(', ')}`);
  if (has('default', 'id')) await tx.executeRaw(`ALTER SEQUENCE ${sequence} OWNED BY ${table}.id`);
  for (const link of lostLinks) await tx.executeRaw(`ALTER TABLE ${table} ADD FOREIGN KEY (${link.column}) REFERENCES ${link.parent}(id) ON DELETE ${link.onDelete}`);
  if (newSequence && sequence) {
    const writers = await tx.executeRaw<{ name: string }>(`SELECT DISTINCT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(x.grantee)) END AS name
      FROM pg_class c, aclexplode(c.relacl) x WHERE c.oid = to_regclass($1) AND x.privilege_type = 'INSERT' AND x.grantee <> c.relowner`, [table]);
    for (const { name } of writers) await tx.executeRaw(`GRANT USAGE, SELECT ON SEQUENCE ${sequence} TO ${name}`);
  }

  if (Object.keys(setAside).length || linksEmptied) await nameSetAsidePages(tx);

  const rowsAfter = await count(tx, `SELECT count(*) AS n FROM ${table}`);
  const moved = Object.values(setAside).reduce((sum, n) => sum + n, 0);
  if (rowsAfter + moved !== rowsBefore) throw new Error(`table-rules repair of ${table} counted ${rowsBefore} row(s) before and ${rowsAfter} + ${moved} set aside after, so it was taken back`);
  const left = (await lostTableRules(tx)).filter(rule => rule.table === table);
  if (left.length) throw new Error(`table-rules repair of ${table} left ${left.map(l => `${l.rule} ${l.column}`).join(', ')}, so it was taken back`);
  return { table, status: 'repaired', rows_before: rowsBefore, rows_after: rowsAfter, numbered,
    ...(moved ? { set_aside: setAside } : {}), ...(Object.keys(wentAlong).length ? { went_along: wentAlong } : {}), ...(linksEmptied ? { links_emptied: linksEmptied } : {}) };
}

class RefusedTable extends Error { constructor(readonly result: TableRulesResult) { super(result.reason); } }

/**
 * Entries without a number that somebody took out of their page: the save could not find the row to delete it. With a number
 * the next save of the page would write them back, so the repair sets them aside. The pages are read before the table is
 * locked; inside the transaction only a page that changed since is read again.
 */
interface TakenOut { now(tx: BrainEngine): Promise<UnkeyedTimelineRow[]> }
async function readTakenOut(engine: BrainEngine): Promise<TakenOut> {
  let known = new Map<number, { revision: string | null; rows: UnkeyedTimelineRow[] }>();
  const read = async (db: BrainEngine) => {
    const before = known;
    known = new Map();
    for (let after = 0; ;) {
      const pages = await unkeyedTimelinePages(db, after);
      if (!pages.length) return;
      for (const page of pages) {
        const same = before.get(page.id);
        known.set(page.id, same && page.revision !== null && same.revision === page.revision ? same : { revision: page.revision, rows: await unkeyedTimelineRowsTakenOut(db, page) });
      }
      after = pages[pages.length - 1]!.id;
    }
  };
  await read(engine);
  return { async now(tx) { await read(tx); return [...known.values()].flatMap(page => page.rows); } };
}

/** Called once pages are erased: in a table that lost its link to them their rows would outlive the page row. A page that is there keeps its rows. */
export async function dropRowsPagesLost(tx: Pick<BrainEngine, 'executeRaw'>, pageIds: readonly number[]): Promise<number> {
  let n = 0;
  for (const { table, column } of pageIds.length ? (await lostTableRules(tx)).filter(rule => rule.parent === 'pages' && MAIN_TABLES[rule.table]!.links[rule.column]![1] === 'CASCADE') : [])
    n += (await tx.executeRaw(`DELETE FROM ${table} t WHERE t.${column} = ANY($1::int[]) AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.id = t.${column}) RETURNING 1`, [[...pageIds]])).length;
  return n;
}

/** A hold on a row numbered 0 holds every row without a number too. GBrain never gives that number, so somebody put the row there to hold them. */
async function rowsHeldBack(db: Pick<BrainEngine, 'executeRaw'>, table: string): Promise<boolean> {
  return (await db.executeRaw(`SELECT 1 FROM ${table} t JOIN needs_rederive n ON n.derived_table = '${table}' AND n.derived_id = '0' WHERE t.id = 0 LIMIT 1`)).length > 0;
}

/** Give one main table its rules back, all or nothing. */
export async function repairTableRules(engine: BrainEngine, table: string, opts: { timeoutMs?: number } = {}): Promise<TableRulesResult> {
  if (!Object.hasOwn(MAIN_TABLES, table)) throw new Error(`not a main table: ${table}`);
  const takenOut = table === 'timeline_entries' ? await readTakenOut(engine) : null;
  try {
    return await engine.transactionDirect(async tx => {
      if (engine.kind === 'postgres') {
        await tx.executeRaw(`SET LOCAL statement_timeout = '${opts.timeoutMs ?? 1_800_000}ms'`);
        await tx.executeRaw(`SET LOCAL lock_timeout = '${resolveSchemaLockTimeoutMs()}ms'`);
      }
      return repairTable(tx, table, takenOut);
    });
  } catch (error) { // capability-refusal-ok: only this file's own refusal becomes a result, everything else is thrown on
    if (error instanceof RefusedTable) return error.result;
    throw error;
  }
}

const WHY_NOT: Record<TableRulesRefusal, string> = {
  not_owner: 'this database role does not own the table; run it as the role that applies migrations',
  unusual_triggers: 'triggers on it are switched off or changed',
  unusual_id_type: 'its id column is not an integer',
  duplicate_ids: 'some numbers are used by more than one row',
  empty_columns: 'rows lack a value that only their writer knew',
  pages_of_missing_sources: 'pages name a source that no longer exists, and GBrain never moves pages away',
  parent_without_key: 'the table it points to has no key itself',
  numbers_exhausted: 'the numbers would pass the end of an integer',
  rows_held_back: 'its row 0 is held back (needs_rederive), and with it every row without a number, which a number would let go; lift that hold first',
};

/** One line on what a repair did, without any row content. */
export function tableRulesLine(result: TableRulesResult): string {
  if (result.status === 'whole') return `${result.table}: nothing is missing.`;
  if (result.status === 'refused') return `${result.table}: not repaired, nothing changed: ${WHY_NOT[result.reason!]}${result.detail ? ` (${result.detail})` : ''}.`;
  const aside = [result.set_aside?.missing_parent && `${result.set_aside.missing_parent} row(s) of pages or sources that no longer exist`, result.set_aside?.taken_out_of_page && `${result.set_aside.taken_out_of_page} timeline entry(ies) that had been taken out of their page`].filter(Boolean);
  const along = Object.entries(result.went_along ?? {}).map(([name, n]) => `${n} of ${name}`);
  return `${result.table}: repaired. ${result.rows_before} row(s) before, ${result.rows_after} now${result.numbered ? `, ${result.numbered} got a number` : ''}${aside.length ? `. Kept in gbrain_repair.set_aside instead: ${aside.join(' and ')}${along.length ? `, and the rows of other tables that belonged to them: ${along.join(', ')}` : ''}` : ''}${result.links_emptied ? `. ${result.links_emptied} reference(s) to a missing row emptied` : ''}.`;
}

/** When `initSchema` last tried; a try that failed or was killed is not repeated by itself for a day. */
const TRIED_KEY = 'table_rules.tried_at';
const AGAIN_AFTER_MS = 24 * 3_600_000;
/** Saving waits for the repair: seconds up to this many rows, about half a minute for two million. A larger table waits for somebody to choose the hour. */
const BY_ITSELF_ROWS = 250_000;

/** The repair `initSchema` runs under the schema migration lock. It never fails the caller: doctor names what is left. */
export async function repairTableRulesOnInit(engine: BrainEngine, upTo = BY_ITSELF_ROWS): Promise<void> {
  const say = (line: string) => { process.stderr.write(`  ${line}\n`); };
  try {
    const tables: string[] = [];
    for (const table of new Set((await lostTableRules(engine)).map(rule => rule.table))) {
      if (await rowsHeldBack(engine, table)) say(tableRulesLine({ table, status: 'refused', reason: 'rows_held_back' }));
      else if ((await engine.executeRaw(`SELECT 1 FROM ${table} OFFSET $1::int LIMIT 1`, [upTo])).length)
        say(`${table}: a key, a default or a link is missing. It has more than ${upTo} rows, so GBrain does not repair it by itself: saving would wait too long. In a quiet hour run: gbrain repair table-rules --apply`);
      else tables.push(table);
    }
    if (!tables.length) return;
    const tried = Date.parse(await engine.getConfig(TRIED_KEY) ?? '');
    if (Date.now() - tried < AGAIN_AFTER_MS) return;
    await engine.setConfig(TRIED_KEY, new Date().toISOString());
    say(`Table rules are missing (a key, a default or a link) on ${tables.join(', ')}; GBrain puts them back now. Saving waits meanwhile.`);
    for (const table of tables) say(tableRulesLine(await repairTableRules(engine, table, { timeoutMs: 180_000 })));
  // capability-refusal-ok: on every engine a start or an upgrade goes on without this repair; the line below says so and doctor names what is left.
  } catch (error) {
    say(`Table rules were not repaired, nothing changed: ${redactConnectionInfo(error instanceof Error ? error.message : String(error))}. Run: gbrain repair table-rules`);
  }
}
