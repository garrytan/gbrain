/** Which snapshot a row of a partly copied table belongs to (src/core/pg-import/copied-rows.ts), on in-memory data. */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareKeys, CopiedRows, isCopied, keyAfter, keyEquals, keyOrder } from '../src/core/pg-import/copied-rows.ts';
import { ImportBundle } from '../src/core/pg-import/import-bundle.ts';
import type { ImportRelation } from '../src/core/pg-import/import-destination.ts';

const relation = (columns: [name: string, type: string, typeOid: number, generated?: true][]): ImportRelation => ({
  relation: 't', key: columns.map(c => c[0]), columns: columns.map(([name, type, typeOid, generated]) => ({ name, type, typeOid, typmod: -1, version: '', ...(generated ? { generated } : {}) })),
});
const NUMBERS = relation([['id', 'bigint', 20]]);
const NAMES = { ...relation([['name', 'text', 25]]), relation: 'names' };
const TEXTS = relation([['a', 'text', 25], ['n', 'integer', 23]]);
const GENERATED = relation([['page', 'integer', 23], ['staging', 'uuid', 2950, true]]);
/** Snapshots that see every transaction below 100, 200 and 300. */
const [S1, S2, S3] = ['100:100:', '200:200:', '300:300:'] as const;

describe('rows copied under several snapshots', () => {
  test('numbers compare as numbers, text by its bytes, and the start of a key before the key', () => {
    const sorted = (r: ImportRelation, keys: string[][]) => [...keys].sort((a, b) => compareKeys(r, a, b));
    expect(sorted(NUMBERS, [['10'], ['9'], ['-2'], ['9007199254740993'], ['9007199254740992']])).toEqual([['-2'], ['9'], ['10'], ['9007199254740992'], ['9007199254740993']]);
    expect(sorted(TEXTS, [['é', '1'], ['a', '10'], ['a', '9'], ['B', '1'], ['a_b', '1'], ['a-b', '1']])).toEqual([['B', '1'], ['a', '9'], ['a', '10'], ['a-b', '1'], ['a_b', '1'], ['é', '1']]);
    expect(compareKeys(GENERATED, ['5'], ['5', '00000000-0000-0000-0000-000000000000'])).toBeLessThan(0);
  });

  test('the SQL asks for the same order and quotes what it is given', () => {
    expect(keyOrder(TEXTS)).toBe('"a"::text COLLATE "C", "n"');
    expect(keyAfter(TEXTS, ["it's", '4'])).toBe(`("a"::text COLLATE "C", "n") > ('it''s'::text, '4'::integer)`);
    expect(keyEquals(GENERATED, ['5'])).toBe(`"page" = '5'::integer`);
  });

  test('a key belongs to the first range that reaches it, unless its row was read again', () => {
    const rows = new CopiedRows(NUMBERS, { ranges: [{ through: ['9'], snapshot: S1 }, { through: ['20'], snapshot: S2 }, { through: null, snapshot: S3 }], rereads: [{ key: ['4'], snapshot: S3 }] });
    const predates = (xid: number) => ['4', '9', '10', '20', '21'].filter(k => rows.predates([k], xid));
    expect(predates(50)).toEqual([]);
    expect(predates(150)).toEqual(['9']);
    expect(predates(250)).toEqual(['9', '10', '20']);
    expect(predates(350)).toEqual(['4', '9', '10', '20', '21']);
    const before = rows.predatesNow(250);
    rows.reread(['10'], S3);
    expect(predates(250)).toEqual(['9', '20']);
    expect(before(['10'])).toBe(true);
  });

  test('rows that share a streamed key belong to the oldest of their snapshots', () => {
    const low = '00000000-0000-0000-0000-000000000000', high = '00000000-0000-4000-8000-0000000000aa';
    const rows = new CopiedRows(GENERATED, { ranges: [{ through: ['5', low], snapshot: S1 }, { through: null, snapshot: S2 }], rereads: [] });
    expect([rows.predates(['5'], 150), rows.predates(['5', high], 150), rows.predates(['6'], 150)]).toEqual([true, true, false]);
  });

  test('a relation is copied once its last range has no end', () => {
    expect([undefined, { ranges: [], rereads: [] }, { ranges: [{ through: ['1'], snapshot: S1 }], rereads: [] }, { ranges: [{ through: null, snapshot: S1 }], rereads: [] }].map(isCopied)).toEqual([false, false, false, true]);
  });

  test('a batch that cannot be stored leaves neither its rows nor how far it reached, and the error names no text key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'copied-rows-'));
    const bundle = ImportBundle.open(join(dir, 'import.sqlite'));
    try {
      await bundle.begin({ source: { systemIdentifier: '1', database: 'd', brainId: 'b', schemaVersion: 1, serverVersion: 170000 }, slot: 's', publication: 'p', relations: [NUMBERS, NAMES] });
      await bundle.opened('0/10');
      const rows = (...ids: string[]) => ids.map(id => ({ key: [id], values: [id] }));
      const stored = async () => { const state = await bundle.state(); return { cursor: state!.cursor, ranges: state!.progress.get('t')!.ranges, keys: [...bundle.rows('t')].map(r => r.key[0]) }; };
      await bundle.writeBase('t', rows('1', '2'), { through: ['2'], snapshot: S1 });
      const before = await stored();
      await expect(bundle.writeBase('t', rows('3', '2'), { through: ['3'], snapshot: S2 })).rejects.toThrow('already holds');
      await expect(bundle.apply([{ kind: 'insert', relation: 't', key: ['4'], values: ['4'] }, { kind: 'delete', relation: 't', key: ['9'] }], '0/20')).rejects.toThrow('does not hold');
      expect(await stored()).toEqual(before);
      for (const op of [{ kind: 'insert', key: ['secret-key'], values: ['secret-key'] }, { kind: 'delete', key: ['secret-other'] }, { kind: 'update', oldKey: ['secret-other'], key: ['secret-other'], values: ['secret-other'], unchanged: [] }] as const) {
        const error = await bundle.apply([{ kind: 'insert', relation: 'names', key: ['secret-key'], values: ['secret-key'] }, { ...op, relation: 'names' }], '0/20').catch(e => e);
        expect(error.code).toBe('change_out_of_sequence');
        expect(String(error)).toMatch(/names key sha256:[0-9a-f]{64}, which/);
        expect(String(error)).not.toContain('secret');
      }
      expect(before).toEqual({ cursor: '0/10', ranges: [{ through: ['2'], snapshot: S1 }], keys: ['1', '2'] });
    } finally {
      bundle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
