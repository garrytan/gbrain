/**
 * v361: the withdrawal and purge ledgers keep a claim's signs. What was forgotten or purged before the upgrade stays so in
 * both spellings, a brain whose schema is replayed keeps its signed rows, and the SQL and JS readings of the signs agree.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { readExportWithdrawals } from '../src/core/export-snapshot.ts';
import { claimMarks } from '../src/core/facts-fence.ts';
import { escapeFenceCell, parseRowCells, stripStrikethrough } from '../src/core/fence-shared.ts';
import { ledgerMarks, marksCover, rowClaimsSql, tableLinesSql } from '../src/core/facts/claim-marks.ts';
import { normalizeLoweredClaim } from '../src/core/facts/withdrawal-schema.ts';
import { MIGRATIONS } from '../src/core/migrate.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { v321 } from '../src/core/schema-migrations/v321-unbacked-entity-keys-guards.ts';
import { encodedPostgres, isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { LEDGERS, rewindLedgerMarks } from './helpers/ledger-marks.ts';
import { testBackends } from './helpers/test-backends.ts';

const [NEGATIVE, POSITIVE] = ['Operating margin was -12% in 2026', 'Operating margin was 12% in 2026'];

for (const backend of testBackends()) describe(`v361 fact ledger marks (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>, pageId: number;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
    pageId = Number((await engine.putPage('companies/acme-example', { type: 'company', title: 'Acme Example', compiled_truth: 'A synthetic company.', timeline: '', frontmatter: {} })).id);
  }, 180_000);
  afterAll(async () => { await close?.(); }, 60_000);

  const ledger = async (table: keyof typeof LEDGERS) => (await engine.executeRaw<{ marks: string }>(`SELECT marks FROM ${table} ORDER BY marks`)).map(r => r.marks);
  const insertFact = (fact: string) => engine.executeRaw<{ expired: boolean }>(`INSERT INTO facts(source_id, fact, kind, visibility, source, entity_slug) VALUES ('default', $1, 'fact', 'world', 'test', 'companies/acme-example')
    RETURNING expired_at IS NOT NULL AS expired`, [fact]);
  const insertTake = (claim: string, n: number) => engine.executeRaw(`INSERT INTO takes(page_id, row_num, claim, kind, holder, weight) VALUES ($1, $2, $3, 'take', 'world', 0.5)`, [pageId, n, claim]);

  // v320 is before the migrations that re-create the guards (v321, v350) with the current body, which reads the new column.
  for (const from of [320, 360]) test(`a brain at v${from} keeps every forget and purge for both spellings`, async () => {
    await engine.executeRaw('DELETE FROM facts');
    await rewindLedgerMarks(engine, from);
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', 'companies/acme-example', gbrain_fact_fingerprint($1))`, [NEGATIVE]);
    await engine.executeRaw(`INSERT INTO fact_purges(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1))`, ['The loss was -$5 per seat']);
    await engine.executeRaw(`INSERT INTO take_purges(source_id, subject, claim_hash) VALUES ('default', '*', gbrain_fact_fingerprint($1))`, ['The loss was -$5 per seat']);
    // An export of a mounted brain reads the ledgers without migrating them.
    expect((await readExportWithdrawals(engine, 'default')).map(r => r.marks)).toEqual(['*', '*']);
    await engine.initSchema();
    expect([await ledger('fact_withdrawals'), await ledger('fact_purges'), await ledger('take_purges')]).toEqual([['*'], ['*'], ['*']]);
    for (const claim of [NEGATIVE, POSITIVE]) expect((await insertFact(claim))[0]!.expired).toBe(true);
    for (const [i, claim] of ['The loss was -$5 per seat', 'The loss was $5 per seat'].entries()) {
      await expect(insertFact(claim)).rejects.toThrow('purged_content');
      await expect(insertTake(claim, i + 1)).rejects.toThrow('purged_content');
    }
    for (const table of Object.keys(LEDGERS)) expect((await engine.executeRaw<{ name: string; keyed: boolean }>(`SELECT c.conname AS name, bool_or(a.attname = 'claim_id') AS keyed
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey) WHERE c.conrelid = $1::regclass AND c.contype = 'p' GROUP BY 1`, [table]))).toEqual([{ name: `${table}_pkey`, keyed: true }]);
  }, 180_000);

  test('signed rows cover one spelling each, and replaying the older migrations neither fails nor widens them', async () => {
    for (const table of ['facts', 'takes', ...Object.keys(LEDGERS)]) await engine.executeRaw(`DELETE FROM ${table}`);
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, marks) SELECT 'default', 'world', 'companies/acme-example', gbrain_fact_fingerprint(c), gbrain_fact_marks(c) FROM unnest($1::text[]) c`, [[NEGATIVE, 'The partner discount is $20', 'The partner discount is 20%']]);
    await engine.executeRaw(`INSERT INTO take_purges(source_id, subject, claim_hash, marks) VALUES ('default', '*', gbrain_fact_fingerprint($1), gbrain_fact_marks($1))`, [NEGATIVE]);
    await insertTake(POSITIVE, 1);
    await expect(insertTake(NEGATIVE, 2)).rejects.toThrow('purged_content');
    // A forgotten row as `forget` leaves it, beside the kept one: v148 reads that context to rebuild the ledger.
    await engine.executeRaw(`INSERT INTO facts(source_id, fact, kind, visibility, source, entity_slug, context, expired_at) VALUES ('default', $1, 'fact', 'world', 'test', 'companies/acme-example', 'forgotten: by the user', now())`, [NEGATIVE]);
    expect((await insertFact(POSITIVE))[0]!.expired).toBe(false);
    const before = await engine.executeRaw('SELECT subject, fact_hash, marks FROM fact_withdrawals ORDER BY 1, 2, 3');
    expect(before).toHaveLength(3);
    for (const version of [148, 169, 174, 228, 264, 361]) {
      const migration = MIGRATIONS.find(m => m.version === version)!;
      await engine.transaction(tx => tx.runMigration(version, migration.sql));
      await migration.handler?.(engine);
    }
    await v321.handler!(engine);
    expect(await engine.executeRaw('SELECT subject, fact_hash, marks FROM fact_withdrawals ORDER BY 1, 2, 3')).toEqual(before);
    expect(await engine.executeRaw('SELECT fact FROM facts WHERE expired_at IS NULL')).toEqual([{ fact: POSITIVE }]);
    expect((await insertFact(NEGATIVE))[0]!.expired).toBe(true);
  }, 120_000);

  // A subject and the signs can be longer than an index entry, and a withdrawal the old key just held must not stop the upgrade.
  test('a ledger row whose subject filled the old key upgrades, and a claim full of signs can be forgotten', async () => {
    const subject = (length: number) => { let text = ''; for (let i = 0; text.length < length; i++) text += createHash('sha256').update(`${length}/${i}`).digest('base64url'); return text.slice(0, length); };
    await rewindLedgerMarks(engine, 360);
    for (let length = 2_580; length < 2_612; length++) await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', $1, gbrain_fact_fingerprint($2))`, [subject(length), NEGATIVE]);
    await engine.initSchema();
    expect(await ledger('fact_withdrawals')).toEqual(Array(32).fill('*'));
    const long = Array.from({ length: 500 }, (_, i) => `-${i}% x`).join(' ');
    expect(ledgerMarks(long).length).toBeGreaterThan(4_000);
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, marks) VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1), gbrain_fact_marks($1))`, [long]);
    expect((await insertFact(long))[0]!.expired).toBe(true);
  }, 180_000);

  // Such a database checks no bytes, so an old name in it can be text that UTF-8 can't hold.
  if (backend === 'postgres') test('a SQL_ASCII database with such a name upgrades and keeps the forget for both spellings', async () => {
    const ascii = await encodedPostgres(process.env.DATABASE_URL!, 'SQL_ASCII');
    try {
      await ascii.engine.initSchema();
      await rewindLedgerMarks(ascii.engine, 360);
      await ascii.engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', 'people/ren' || chr(233), gbrain_fact_fingerprint($1))`, [NEGATIVE]);
      await ascii.engine.initSchema();
      expect(await ascii.engine.executeRaw('SELECT marks, length(claim_id) AS id FROM fact_withdrawals')).toEqual([{ marks: '*', id: 64 }]);
      for (const claim of [NEGATIVE, POSITIVE]) expect(await ascii.engine.executeRaw(`INSERT INTO facts(source_id, fact, kind, visibility, source, entity_slug) VALUES ('default', $1, 'fact', 'world', 'test', 'people/ren' || chr(233)) RETURNING expired_at IS NOT NULL AS expired`, [claim])).toEqual([{ expired: true }]);
    } finally { await ascii.close(); }
  }, 180_000);

  test('the database reads the signs of a claim as gbrain does', async () => {
    const claims = readFileSync(join(import.meta.dir, 'fixtures/facts/close-pairs.tsv'), 'utf8').split(/[\n\t]/).filter(Boolean);
    const parts = ['-', '\u2013', '~', '5', '12', '%', '$', '\u20ac', 'USD', ' ', '  ', '(', ')', 'a', 'BBB', 'bbb', 'usd', 'O', '\u00e9', '\u4e2d', '<', '>', '=', '!', ',', '.', '/', ':', '*', '^', "'", '"', '\u2019', '\u201d', '\ud83d\udd3b', '\u00a0', 'x', '\u00b2', '\u3000', '\n', '+', '#', '\u2014', '\u2212', '_', '\u0301'];
    let seed = 7;
    const next = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return (seed >> 8) % n; };
    for (let i = 0; i < 16_000; i++) claims.push(Array.from({ length: 1 + next(12) }, () => parts[next(parts.length)]).join(''));
    claims.push('-1 '.repeat(1_333), '-1 '.repeat(1_334), '\u0001-5\u0002', '\ud83d\ude00'.repeat(4_000), '\ud83d\ude00'.repeat(4_001));
    const rows = await engine.executeRaw<{ claim: string; marks: string }>('SELECT c AS claim, gbrain_fact_marks(c) AS marks FROM unnest($1::text[]) c', [claims]);
    expect(rows.length).toBe(claims.length);
    expect(rows.filter(r => r.marks !== ledgerMarks(r.claim)).slice(0, 5)).toEqual([]);
    // The fingerprint ignores case, so the signs must too, or a forgotten claim comes back in other capitals.
    expect(claims.filter(c => ledgerMarks(c) !== ledgerMarks(c.toLowerCase()) || ledgerMarks(c) !== ledgerMarks(c.toUpperCase())).slice(0, 5)).toEqual([]);
    expect(rows.filter(r => r.marks !== '').length).toBeGreaterThan(1_000);
    expect(rows.filter(r => r.marks === '*')).toHaveLength(2);
    const marks = [...new Set(rows.map(r => r.marks))];
    const pairs = marks.flatMap((a, i) => [a, marks[(i * 7 + 1) % marks.length]!, a.replaceAll('-', '?'), a.replace(/[<>!]/g, ':'), a.replace(/\d+([$%])/g, '0$1'), a.split(' ').slice(1).join(' ')].map(b => ({ a, b })));
    const covers = await engine.executeRaw<{ a: string; b: string; cover: boolean; back: boolean }>(`SELECT p.a, p.b, gbrain_fact_marks_cover(p.a, p.b) AS cover, gbrain_fact_marks_cover(p.b, p.a) AS back FROM jsonb_to_recordset($1::text::jsonb) p(a text, b text)`, [JSON.stringify(pairs)]);
    expect(covers.filter(p => p.cover !== marksCover(p.a, p.b) || p.back !== p.cover).slice(0, 5)).toEqual([]);
    expect(covers.filter(p => !p.cover).length).toBeGreaterThan(50);
  }, 60_000);

  test('the database finds the claim of every table row that gbrain reads', async () => {
    const pieces = ['\\', '|', '<br>', '<br/>', '\n', '\r\n', '~~', 'gbrain:facts:begin', 'gbrain:takes:end', 'gbrain&#58;', 'gbrain&amp;#58;', 'gbrain&amp;amp;#58;', 'facts:begin', 'takes:end', 'query', '&#58;', '&amp;', '5%', '-', '$', 'a', 'b7', ' ', '  ', '\t', '\u00a0', '.', '#', '"', '\u00e9', 'C:'];
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const rows: Array<{ line: string; claim: string }> = [];
    for (let i = 0; i < 9000; i++) {
      const claim = Array.from({ length: 1 + pick(7) }, () => pieces[pick(pieces.length)]!).join('');
      const line = [`| ${i} | ${escapeFenceCell(claim)} | fact |`, `|  ${i} | fact |  ${escapeFenceCell(claim)}  |\r`, `|${i}|fact| ${claim.replace(/[\n\r|]/g, '')} |`][i % 3]!;
      const cells = parseRowCells(line)!, read = stripStrikethrough(cells[i % 3 === 0 ? 1 : 2]!);
      if (cells.length === 3 && !read.struck) rows.push({ line, claim: read.text });
    }
    const body = `Text.\n<!--- gbrain:facts:begin -->\n${rows.map(r => r.line).join('\n')}\n<!--- gbrain:facts:end -->\n`;
    const missed = await engine.executeRaw<{ claim: string }>(`SELECT r.claim FROM unnest($2::text[], $3::text[]) AS r(n, claim) LEFT JOIN (${tableLinesSql('$1::text')}) AS t ON substring(t.line, '^[|] ?([0-9]+) ?[|]') = r.n
      WHERE t.line IS NULL OR gbrain_fact_fingerprint(r.claim) NOT IN ${rowClaimsSql('t.line')}`, [body, rows.map(r => /[0-9]+/.exec(r.line)![0]), rows.map(r => r.claim)]);
    expect([rows.length > 4000, missed]).toEqual([true, []]);
  }, 60_000);

  test('a claim written another way has marks that cover it, and one with another sign or unit has not', async () => {
    const amounts = ['-12%', '<18', '> 18', '-$5', '$20', '20%', '-\u09f3500', '-USD 12', '< -12%', '-.5', '5 to 10%', '!= 7', '-US$5', '(-3%)', '-$1,200', '<= 4', '2010-2014'];
    const layouts: Array<(text: string) => string> = [
      text => text.replace(/([-<>=])(?=[^\s=])/g, '$1 '), text => text.replace(/([\d.]+)/g, '($1)'), text => text.replace(/([\d.]+)/g, '"$1"'), text => text.replace(/-(USD |US\$|\$)/g, '$1-'),
      text => text.replace(/\$([\d.]+)/g, '$1$'), text => text.replace(/-/g, '\u2013'), text => text.toLowerCase(), text => text.toUpperCase(), text => text.replace(/ /g, '  '), text => `"${text}"`, text => `${text}.`,
    ];
    const claims = amounts.flatMap(one => amounts.map(two => `Margin was ${one}, then ${two} in 2026`));
    const pairs = claims.flatMap(a => layouts.map(layout => ({ a, b: layout(a) })));
    const read = await engine.executeRaw<{ a: string; b: string; same: boolean; cover: boolean }>(`SELECT p.a, p.b, gbrain_fact_fingerprint(p.a) = gbrain_fact_fingerprint(p.b) AS same,
      gbrain_fact_marks_cover(gbrain_fact_marks(p.a), gbrain_fact_marks(p.b)) AS cover FROM jsonb_to_recordset($1::text::jsonb) p(a text, b text)`, [JSON.stringify(pairs)]);
    expect(read.filter(p => p.same).length).toBeGreaterThan(2_000);
    expect(read.filter(p => p.same && !p.cover).slice(0, 5)).toEqual([]);
    expect(pairs.filter(p => !marksCover(ledgerMarks(p.a), ledgerMarks(p.b)) && read.some(r => r.a === p.a && r.b === p.b && r.same)).slice(0, 5)).toEqual([]);
    const other = claims.flatMap(a => [a.replace('was -', 'was '), a.replace('was <', 'was >'), a.replace('was $20', 'was 20%'), a.replace('then -', 'then '), a.replace('then 20%', 'then $20')].filter(b => b !== a).map(b => ({ a, b })));
    expect(other.length).toBeGreaterThan(200);
    expect(other.filter(p => marksCover(ledgerMarks(p.a), ledgerMarks(p.b))).slice(0, 5)).toEqual([]);
  }, 60_000);
});

// A save takes two claims with the same words and the same `claimMarks` for one that is only written differently.
test('two spellings of one claim cover each other, whatever stands between a number and its sign', () => {
  const words = ['5', '12', '1', '000', 'acme', 'thb', 'was', 'a', '2024'];
  const gaps = [' ', '-', ' -', ' - ', '$', ' $', '-$', '$-', '%', '% ', '%-', '% - ', ' (', ') ', '(', ')', ',', ', ', '/', '"', ' "', '" ', '<', ' <', ' < ', '>', ' > ', '<=', ' \u2014 ', '\u2014', '\u2013',
    '*', '**', '\\', '`', '\u201c', '\u201d', '{', '}', '.', '. ', '~', ' ~', ': ', "'", ' !=', ' != ', '=', '|', '_'];
  let seed = 11, pairs = 0;
  const next = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return (seed >> 8) % n; };
  const gap = () => gaps[next(gaps.length)]! + (next(3) ? '' : gaps[next(gaps.length)]!);
  const apart: string[][] = [];
  for (let round = 0; round < 1_500; round++) {
    const said = Array.from({ length: 1 + next(3) }, () => words[next(words.length)]!), alike = new Map<string, string>();
    for (let i = 0; i < 400; i++) {
      const claim = ((next(2) ? '' : gap()) + said.map((word, at) => word + (at < said.length - 1 || next(2) ? gap() : '')).join('')).trim();
      const key = `${normalizeLoweredClaim(claim.replace(/\s+/g, ' '))} ${claimMarks(claim)}`, other = alike.get(key);
      if (other !== undefined && other !== claim) { pairs++; if (!marksCover(ledgerMarks(other), ledgerMarks(claim))) apart.push([other, claim]); }
      alike.set(key, claim);
    }
  }
  expect(pairs).toBeGreaterThan(100_000);
  expect(apart.slice(0, 5)).toEqual([]);
}, 60_000);
