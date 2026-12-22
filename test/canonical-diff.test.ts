/**
 * Canonical diff (src/core/pg-import/canonical-diff.ts), change-stream decoding (pgoutput.ts) and WAL positions, on
 * in-memory data. test/pg17-source-reader.serial.test.ts runs the same comparison on a real PostgreSQL 17 import.
 */
import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { bundleSide, canonicalDiff, type DiffSide } from '../src/core/pg-import/canonical-diff.ts';
import { ImportBundle } from '../src/core/pg-import/import-bundle.ts';
import { encodeKey, formatLsn, parseLsn, type ImportOp, type ImportRelation, type LeftOut } from '../src/core/pg-import/import-destination.ts';
import { decodeTransactions, visibleIn } from '../src/core/pg-import/pgoutput.ts';

type Row = (string | null)[];
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const relation = (name: string, columns: Record<string, string>): ImportRelation => ({
  relation: name, key: ['id'], columns: Object.entries(columns).map(([column, type]) => ({ name: column, type, typeOid: 0, typmod: 0, version: '' })),
});
const PAGES = relation('pages', { deleted_at: 'timestamptz', frontmatter: 'jsonb', id: 'integer', page_readers: 'text[]' });
const CHUNKS = relation('content_chunks', { embedding: 'vector(4)', id: 'integer' });
const GROUPS = relation('access_groups', { id: 'text', name: 'text' });
const base = (): Record<string, Row[]> => ({
  pages: [[null, '{"readable_by": ["a"]}', '1', '{a}'], ['2026-01-01', '{}', '10', null], [null, '{}', '2', null]],
  content_chunks: [['[1,2,3,4]', '1']],
  access_groups: [['g1', 'Group']],
});
function side(rows: Record<string, Row[]>, extra: Partial<DiffSide> = {}, relations = [GROUPS, CHUNKS, PAGES]): DiffSide {
  return { engine: 'memory', relations, rows: name => {
    const r = relations.find(x => x.relation === name)!;
    const at = r.columns.findIndex(c => c.name === 'id');
    return (rows[name] ?? []).map(values => ({ key: [values[at]!], values }));
  }, ...extra };
}
const change = (edit: (rows: Record<string, Row[]>) => void) => { const rows = base(); edit(rows); return side(rows); };

describe('canonical diff', () => {
  test('equal content passes, with every row counted', async () => {
    const report = await canonicalDiff(side(base()), side(base()));
    expect({ verdict: report.verdict, rows: report.rows, first: report.first }).toEqual({ verdict: 'same', rows: 5, first: undefined });
    expect(report.relations.map(r => [r.relation, r.rows])).toEqual([['access_groups', 1], ['content_chunks', 1], ['pages', 3]]);
  });

  test('a bundle returns every row in key order, one whose only key is the empty text included', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg17-bundle-'));
    const bundle = ImportBundle.open(join(dir, 'import.sqlite'));
    try {
      const source = { systemIdentifier: '1', database: 'd', brainId: 'b', schemaVersion: 1, serverVersion: 170000 };
      await bundle.begin({ source, slot: 's', publication: 's', relations: [GROUPS] });
      const keys = ['', ...Array.from({ length: 1200 }, (_, i) => `k${String(i).padStart(4, '0')}`)];
      await bundle.writeBase('access_groups', keys.map(k => ({ key: [k], values: [k, 'x'] })), { through: null, snapshot: '1:1:' });
      expect([...bundle.rows('access_groups')].map(r => r.key[0])).toEqual(keys);
    } finally {
      bundle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a sealed bundle holds no text of a row that was deleted or changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg17-bundle-'));
    const path = join(dir, 'import.sqlite');
    const bundle = ImportBundle.open(path);
    try {
      const source = { systemIdentifier: '1', database: 'd', brainId: 'b', schemaVersion: 1, serverVersion: 170000 };
      await bundle.begin({ source, slot: 's', publication: 's', relations: [GROUPS] });
      await bundle.opened('0/1');
      let state = 7, made = 0;
      const next = (below: number) => (state = (state * 1103515245 + 12345) % 2 ** 31) % below;
      const live: { key: string; value: string }[] = [], gone: string[] = [];
      const text = () => `${'x'.repeat(next(900))}marker-${made++}-end`;
      const ops: ImportOp[] = [];
      for (let i = 0; i < 60_000; i++) {
        const row = live.length && next(100) < 40 ? live[next(live.length)]! : undefined;
        if (!row) {
          live.push({ key: `k${next(1e9)}-${i}`, value: text() });
          ops.push({ kind: 'insert', relation: 'access_groups', key: [live.at(-1)!.key], values: [live.at(-1)!.key, live.at(-1)!.value] });
          continue;
        }
        gone.push(row.value);
        if (next(4)) {
          ops.push({ kind: 'delete', relation: 'access_groups', key: [row.key] });
          live[live.indexOf(row)] = live.at(-1)!;
          live.pop();
        } else {
          row.value = text();
          ops.push({ kind: 'update', relation: 'access_groups', oldKey: [row.key], key: [row.key], values: [row.key, row.value], unchanged: [] });
        }
      }
      const markers = new Set(gone.map(value => value.slice(value.indexOf('marker'))));
      const left = () => (readFileSync(path, 'latin1').match(/marker-\d+-end/g) ?? []).filter(marker => markers.has(marker)).length;
      await bundle.apply(ops, '0/2');
      const before = left();
      await bundle.complete({ sequences: [], floors: {}, leftOut: [] });
      await bundle.seal();
      expect({ before: before > 0, after: left() }).toEqual({ before: true, after: 0 });
      expect(new Map([...bundle.rows('access_groups')].map(r => [r.key[0]!, r.values[1]!]))).toEqual(new Map(live.map(r => [r.key, r.value])));
    } finally {
      bundle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a sealed bundle names no deleted key in its progress, and one killed before the seal cannot be compared until it is sealed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg17-bundle-'));
    const path = join(dir, 'import.sqlite');
    const relation = 'access_groups';
    try {
      let bundle = ImportBundle.open(path);
      await bundle.begin({ source: { systemIdentifier: '1', database: 'd', brainId: 'b', schemaVersion: 1, serverVersion: 170000 }, slot: 's', publication: 's', relations: [GROUPS] });
      await bundle.opened('0/1');
      await bundle.writeBase(relation, [{ key: ['gone-boundary'], values: ['gone-boundary', 'v'] }], { through: ['gone-boundary'], snapshot: '1:1:' });
      await bundle.writeBase(relation, [], { through: null, snapshot: '2:2:' });
      await bundle.apply([{ kind: 'reread', relation, key: ['gone-reread'], rows: [{ key: ['gone-reread'], values: ['gone-reread', 'v'] }], snapshot: '3:3:' }], '0/2');
      await bundle.apply(['gone-boundary', 'gone-reread'].map(key => ({ kind: 'delete', relation, key: [key] })), '0/3');
      await expect(bundle.seal()).rejects.toMatchObject({ code: 'bundle_invalid' });
      await bundle.complete({ sequences: [], floors: {}, leftOut: [] });
      await bundle.seal();
      expect(readFileSync(path, 'latin1')).not.toContain('gone-');
      bundle.close();

      const raw = new Database(path);
      raw.run("CREATE TABLE left_over AS SELECT 'gone-by-kill' AS text");
      raw.run('PRAGMA secure_delete = OFF');
      raw.run('DROP TABLE left_over');
      raw.run("DELETE FROM meta WHERE name = 'sealed'");
      raw.close();
      expect(readFileSync(path, 'latin1')).toContain('gone-by-kill');
      bundle = ImportBundle.open(path);
      await expect(bundleSide(bundle)).rejects.toThrow('not complete');
      await bundle.seal();
      expect((await bundleSide(bundle)).relations).toEqual([GROUPS]);
      bundle.close();
      expect(readFileSync(path, 'latin1')).not.toContain('gone-');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a bundle whose final rewrite has no room says how much is missing, stays unsealed and can be sealed later', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg17-bundle-'));
    const bundle = ImportBundle.open(join(dir, 'import.sqlite'));
    try {
      await bundle.begin({ source: { systemIdentifier: '1', database: 'd', brainId: 'b', schemaVersion: 1, serverVersion: 170000 }, slot: 's', publication: 's', relations: [GROUPS] });
      await bundle.opened('0/1');
      await bundle.writeBase('access_groups', [{ key: ['a'], values: ['a', 'x'.repeat(100_000)] }], { through: null, snapshot: '1:1:' });
      await bundle.complete({ sequences: [], floors: {}, leftOut: [] });
      const refused = await bundle.seal(() => 1000).catch(e => e as Error & { code: string });
      expect(refused).toMatchObject({ code: 'disk_full' });
      const [, needed, missing] = /needs (\d+) bytes free in \S+, (\d+) more than there are/.exec(refused!.message)!;
      expect({ enough: Number(needed) >= statSync(join(dir, 'import.sqlite')).size, missing: Number(missing) }).toEqual({ enough: true, missing: Number(needed) - 1000 });
      expect(bundle.sealed).toBe(false);
      await bundle.seal();
      expect((await canonicalDiff(await bundleSide(bundle), await bundleSide(bundle))).verdict).toBe('same');
    } finally {
      bundle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the check for room before the final rewrite does not count what deleted rows took', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg17-bundle-'));
    const [path, keys] = [join(dir, 'import.sqlite'), Array.from({ length: 100 }, (_, i) => [String(i).padStart(3, '0')])];
    const bundle = ImportBundle.open(path);
    try {
      await bundle.begin({ source: { systemIdentifier: '1', database: 'd', brainId: 'b', schemaVersion: 1, serverVersion: 170000 }, slot: 's', publication: 's', relations: [GROUPS] });
      await bundle.opened('0/1');
      await bundle.writeBase('access_groups', keys.map(key => ({ key, values: [key[0]!, 'x'.repeat(50_000)] })), { through: null, snapshot: '1:1:' });
      await bundle.apply(keys.slice(10).map(key => ({ kind: 'delete' as const, relation: 'access_groups', key })), '0/2');
      await bundle.complete({ sequences: [], floors: {}, leftOut: [] });
      const [full, refused] = [statSync(path).size, await bundle.seal(() => 0).catch(e => e as Error)];
      const needed = Number(/needs (\d+) bytes free/.exec(refused!.message)![1]);
      await bundle.seal();
      const rewritten = statSync(path).size;
      expect({ tooLittle: needed < 2 * rewritten, tooMuch: needed > 2.2 * rewritten, full: full > 5 * rewritten }).toEqual({ tooLittle: false, tooMuch: false, full: true });
    } finally {
      bundle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('equal rows are not called the same when either side leaves data out, and a table without rows is named as empty', async () => {
    const left = (name: string, rows: number | null): LeftOut => ({ name, state: 'excluded', reason: 'r', rows });
    const compared = async (expected?: LeftOut[], actual?: LeftOut[]) => {
      const { verdict, leftOut } = await canonicalDiff(side(base(), { leftOut: expected }), side(base(), { leftOut: actual }));
      return { verdict, leftOut };
    };
    expect(await compared()).toEqual({ verdict: 'same', leftOut: [] });
    for (const sides of [[[left('t', 0)], undefined], [undefined, [left('t', 0)]]]) expect(await compared(...sides)).toEqual({ verdict: 'incomplete', leftOut: [left('t', 0)] });
    expect(await compared([left('t', 2)], [left('t', 1), left('s', null)])).toEqual({ verdict: 'incomplete', leftOut: [left('s', null), left('t', 2)] });
    const empty = { ...base(), access_groups: [] };
    expect((await canonicalDiff(side(empty), side(empty))).relations.map(r => [r.relation, r.state])).toEqual([['access_groups', 'empty'], ['content_chunks', 'copied'], ['pages', 'copied']]);
    expect(await canonicalDiff(side({}, { leftOut: [left('t', 3)] }), side({}))).toMatchObject({ verdict: 'nothing_compared', leftOut: [left('t', 3)] });
  });

  test('two empty sides prove nothing', async () => {
    expect((await canonicalDiff(side({}), side({}))).verdict).toBe('nothing_compared');
  });

  test('names the first difference of each kind', async () => {
    const first = async (actual: DiffSide, expected = side(base())) => {
      const { verdict, first: d } = await canonicalDiff(expected, actual);
      expect(verdict).toBe('different');
      return { relation: d!.relation, kind: d!.kind, key: d!.key, column: d!.column, access: d!.access };
    };
    expect(await first(change(r => { r.pages!.splice(1, 1); }))).toEqual({ relation: 'pages', kind: 'missing_row', key: '10', column: undefined, access: false });
    expect(await first(change(r => { r.pages!.push([null, '{}', '3', null]); }))).toEqual({ relation: 'pages', kind: 'extra_row', key: '3', column: undefined, access: false });
    expect(await first(change(r => { r.pages!.push([null, '{}', '3', null]); }), side(base(), { wasDeleted: (_, key) => key[0] === '3' })))
      .toEqual({ relation: 'pages', kind: 'resurrected_row', key: '3', column: undefined, access: false });
    expect(await first(change(r => { r.pages![1]![0] = null; }))).toEqual({ relation: 'pages', kind: 'resurrected_row', key: '10', column: 'deleted_at', access: false });
    expect(await first(change(r => { r.pages![2]![1] = '{"x": 1}'; }))).toEqual({ relation: 'pages', kind: 'changed_field', key: '2', column: 'frontmatter', access: false });
    expect(await first(change(r => { r.pages![0]![1] = '{}'; }))).toEqual({ relation: 'pages', kind: 'changed_field', key: '1', column: 'frontmatter', access: true });
    expect(await first(change(r => { r.pages![0]![3] = null; }))).toEqual({ relation: 'pages', kind: 'changed_field', key: '1', column: 'page_readers', access: true });
    expect(await first(change(r => { r.access_groups = []; }))).toEqual({ relation: 'access_groups', kind: 'missing_row', key: `sha256:${sha256('g1')}`, column: undefined, access: true });
    expect(await first(change(r => { r.content_chunks![0]![0] = '[1,2,3]'; }))).toEqual({ relation: 'content_chunks', kind: 'dimension_mismatch', key: '1', column: 'embedding', access: false });
    expect(await first(side(base(), {}, [GROUPS, relation('content_chunks', { embedding: 'vector(8)', id: 'integer' }), PAGES])))
      .toEqual({ relation: 'content_chunks', kind: 'dimension_mismatch', key: undefined, column: 'embedding', access: false });
    expect(await first(side(base(), {}, [GROUPS, PAGES]))).toEqual({ relation: 'content_chunks', kind: 'missing_relation', key: undefined, column: undefined, access: false });
    expect(await first(side(base(), {}, [GROUPS, relation('content_chunks', { id: 'integer' }), PAGES])))
      .toEqual({ relation: 'content_chunks', kind: 'column_mismatch', key: undefined, column: 'embedding', access: false });
  });

  test('a report holds no row text, and rows out of key order are refused', async () => {
    const report = await canonicalDiff(side(base()), change(r => { r.pages![2]![1] = '{"secret": "text"}'; }));
    expect(JSON.stringify(report)).not.toContain('secret');
    const reversed = () => change(r => { r.pages!.reverse(); });
    await expect(canonicalDiff(reversed(), reversed())).rejects.toThrow('not in key order');
  });

  test('a key that is not made of integers appears only as a hash', async () => {
    const TOKENS = relation('oauth_tokens', { id: 'text', scope: 'text' });
    const tokens = (...rows: Row[]) => side({ oauth_tokens: rows }, {}, [TOKENS]);
    const reports = [
      await canonicalDiff(tokens(['secret-key', 'a']), tokens()),
      await canonicalDiff(tokens(), tokens(['secret-key', 'a'])),
      await canonicalDiff(tokens(['secret-key', 'a']), tokens(['secret-key', 'b'])),
    ];
    for (const { first } of reports) expect(first!.key).toBe(`sha256:${sha256('secret-key')}`);
    expect(JSON.stringify(reports)).not.toContain('secret-key');
    const unordered = await canonicalDiff(tokens(['z', 'a'], ['secret-key', 'a']), tokens(['z', 'a'], ['secret-key', 'a'])).catch(e => String(e));
    expect(unordered).toContain('not in key order');
    expect(unordered).not.toContain('secret-key');
  });
});

describe('change stream', () => {
  test('a snapshot sees what committed before it, also across the 32-bit transaction id wraparound', () => {
    expect([9, 10, 11, 12, 13].map(xid => visibleIn('10:13:10,12', xid))).toEqual([true, false, true, false, false]);
    const wrap = 1n << 32n;
    const snapshot = `${wrap + 2n}:${wrap + 5n}:${wrap + 2n}`;
    expect([4294967295, 1, 2, 3, 5, 100].map(xid => visibleIn(snapshot, xid))).toEqual([true, true, false, true, false, false]);
    expect(visibleIn(`${wrap - 3n}:${wrap - 1n}:`, 4)).toBe(false);
  });

  test('refuses a stream that is cut short or uses a table it never described', async () => {
    const collect = async (messages: Buffer[]) => { for await (const _ of decodeTransactions(messages)); };
    const begin = Buffer.concat([Buffer.from('B'), Buffer.alloc(20)]);
    await expect(collect([begin])).rejects.toMatchObject({ code: 'unsupported_message' });
    await expect(collect([begin, Buffer.from([0x49, 0, 0, 0, 9, 0x4e, 0, 0])])).rejects.toMatchObject({ code: 'unsupported_message' });
    await expect(collect([begin.subarray(0, 9)])).rejects.toMatchObject({ code: 'unsupported_message' });
    await expect(collect([begin, Buffer.from('?')])).rejects.toMatchObject({ code: 'unsupported_message' });
  });

  test('WAL positions compare as numbers and keys in code-point order', () => {
    expect(parseLsn('A/0') > parseLsn('9/FFFFFFFF')).toBe(true);
    expect(formatLsn(parseLsn('16/B374D848'))).toBe('16/B374D848');
    expect(() => parseLsn('nonsense')).toThrow();
    const keys = [['a', 'b'], ['a'], ['a-b'], ['é'], ['Z'], ['a', '']];
    expect(keys.sort((a, b) => Buffer.compare(encodeKey(a), encodeKey(b)))).toEqual([['Z'], ['a'], ['a', ''], ['a', 'b'], ['a-b'], ['é']]);
  });
});
