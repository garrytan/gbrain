/**
 * scripts/recover-rust-brain.ts, the way out of a brain of the retired first Rust engine. The brains in
 * test/fixtures/old-rust-brains/ were written by published gbrain releases, one or more for every store format they had.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { claimHashes, exportRecords, newSummary, recoverRustBrain, TYPES, type RecoverSummary } from '../scripts/recover-rust-brain.ts';
import { openRedbTable, xxh3, type RedbTable } from '../scripts/lib/redb-reader.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { FILE, INGEST, JOB, LINK_CONTEXT, LOOP, PAGES, RAW_DATA, SEGMENTED, TAKE, TEXT, TIMELINE } from './fixtures/old-rust-brains/content.ts';

const FIXTURES = join(import.meta.dir, 'fixtures', 'old-rust-brains');
interface Brain { file: string; release: string; kind: 'brain' | 'shadow' | 'backup' | 'restored'; sha256: string; FORMAT: { format_version: number; brain_id: string } | null }
const BRAINS: Brain[] = JSON.parse(readFileSync(join(FIXTURES, 'brains.json'), 'utf8'));
type Line = { kind: string; key_hex: string; key_parts?: string[]; record: any; [label: string]: unknown };

let work: string;
beforeAll(() => { work = mkdtempSync(join(tmpdir(), 'recover-rust-brain-')); });
afterAll(() => rmSync(work, { recursive: true, force: true }));

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
const bytesOf = (brain: Brain): Buffer => gunzipSync(readFileSync(join(FIXTURES, brain.file)));
/** The fixture on disk as a user has it: a brain folder, or a backup file. */
function unpack(brain: Brain, name: string, change?: (records: Buffer) => void): string {
  const path = join(work, name), data = bytesOf(brain);
  change?.(data);
  if (brain.kind === 'backup') { writeFileSync(path, data); return path; }
  mkdirSync(path);
  writeFileSync(join(path, 'records.redb'), data);
  writeFileSync(join(path, 'FORMAT'), JSON.stringify(brain.FORMAT));
  return path;
}
const linesOf = (out: string, type: string): string[] => existsSync(join(out, 'records', `${type}.jsonl`)) ? readFileSync(join(out, 'records', `${type}.jsonl`), 'utf8').trimEnd().split('\n') : [];
const recordsOf = (out: string, type: string): Line[] => linesOf(out, type).map(line => JSON.parse(line));
const filesOf = (dir: string): string[] => (readdirSync(dir, { recursive: true }) as string[]).map(f => f.split('\\').join('/')).filter(f => statSync(join(dir, f)).isFile()).sort();
const NATIVE = BRAINS.find(b => b.kind === 'brain' && b.FORMAT?.format_version === 25)!;
/** A source anyone may read: without its record, nothing in it counts as public. */
const OPEN: [string, string] = ['Sdefault', '{"id":"default","config":{}}'];
const memoryTable = (rows: Array<[string | Buffer, string | Buffer]>): RedbTable => {
  const pairs = rows.map(([k, v]) => [Buffer.from(k), Buffer.from(v)] as [Buffer, Buffer]).sort(([a], [b]) => Buffer.compare(a, b));
  return { length: pairs.length, entries: function* (prefix) { for (const pair of pairs) if (!prefix || pair[0].subarray(0, prefix.length).equals(prefix)) yield pair; }, close: () => {} };
};

test('the fixtures cover every store format a release wrote', () => {
  expect([...new Set(BRAINS.flatMap(b => b.FORMAT?.format_version ?? []))].sort((a, b) => a - b)).toEqual([7, 19, 20, 25, 26, 28]);
  for (const brain of BRAINS) expect(sha256(bytesOf(brain))).toBe(brain.sha256);
});

for (const brain of BRAINS) describe(brain.file, () => {
  let from: string, out: string, summary: RecoverSummary;
  /** v0.60.773.0 could not write a page stored in segments, and a shadow copy does not say reliably which rows are owner-only. */
  const segmented = brain.release !== 'v0.60.773.0', marksUnknown = brain.kind === 'shadow';
  beforeAll(async () => {
    from = unpack(brain, brain.file.replace('.gz', ''));
    out = `${from}-out`;
    summary = await recoverRustBrain(from, out);
  });
  const folder = (page: string): string => marksUnknown && !page.startsWith('owner-only-') ? `owner-only-${page}` : page;
  const one = (type: string, match: (line: Line) => boolean): Line => { const found = recordsOf(out, type).filter(match); expect(found).toHaveLength(1); return found[0]!; };

  test('reads every record and leaves the original as it was', () => {
    expect({ complete: summary.complete, unreadable: summary.unreadable, unknown: summary.owner_only_unknown, shadow: summary.shadow_copy })
      .toEqual({ complete: true, unreadable: [], unknown: marksUnknown, shadow: brain.kind === 'shadow' });
    expect(sha256(readFileSync(brain.kind === 'backup' ? from : join(from, 'records.redb')))).toBe(brain.sha256);
    if (brain.kind !== 'backup') expect(readdirSync(from).sort()).toEqual(['FORMAT', 'records.redb']);
  });

  test('the JSON files hold every key and value of the store, byte for byte, apart from login secrets', () => {
    const table = openRedbTable(brain.kind === 'backup' ? (() => { const d = join(work, `${brain.file}.redb`), data = bytesOf(brain), at = data.indexOf('redb\x1a\n', 0, 'latin1'); writeFileSync(d, data.subarray(at, at + (JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).source['records.redb'].size))); return d; })() : join(from, 'records.redb'), 'kv');
    const stored = new Map([...table.entries()].map(([k, v]) => [k.toString('hex'), Buffer.from(v)]));
    table.close();
    for (const type of filesOf(join(out, 'records')).map(f => f.replace('.jsonl', ''))) for (const line of linesOf(out, type)) {
      const { key_hex } = JSON.parse(line), value = stored.get(key_hex)!;
      const text = line.slice(line.indexOf(',"record":') + ',"record":'.length, -1);
      if (type === 'index-entries') expect(JSON.parse(line).value_base64).toBe(value.toString('base64'));
      else if (type === 'config' || type === 'store_metadata') expect(JSON.parse(text)).toBe(value.toString('utf8'));
      else if (type === 'shared_skill_token_secret') expect(text).toBe(value.toString('utf8').replace(/"token_secret":"[^"]*"/, '"token_secret":"[omitted login secret]"'));
      else expect(text).toBe(value.length === 0 ? 'null' : value.toString('utf8'));
      stored.delete(key_hex);
    }
    expect([...stored.keys()]).toEqual([]);
  });

  test('the manifest lists every file with its size and hash, and only the owner can read them', () => {
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ export_version: 1, complete: true, records: summary.records });
    expect([...manifest.files.map((f: { path: string }) => f.path), 'manifest.json'].sort()).toEqual(filesOf(out));
    for (const file of manifest.files) { const data = readFileSync(join(out, file.path)); expect({ size: file.size, sha256: file.sha256 }).toEqual({ size: data.length, sha256: sha256(data) }); }
    for (const [type, n] of Object.entries(manifest.exported)) expect(linesOf(out, type)).toHaveLength(n as number);
    expect(linesOf(out, 'index-entries')).toHaveLength(manifest.index_entries);
    if (process.platform !== 'win32') for (const path of ['.', ...readdirSync(out, { recursive: true }) as string[]]) expect(statSync(join(out, path)).mode & 0o077).toBe(0);
  });

  test('each page is Markdown in the folder that says who may read it', () => {
    for (const page of PAGES) {
      const parsed = parseMarkdown(readFileSync(join(out, folder(page.folder), page.source, `${page.slug}.md`), 'utf8'), `${page.slug}.md`);
      expect({ type: parsed.type, title: parsed.title, compiled_truth: parsed.compiled_truth, timeline: parsed.timeline, frontmatter: parsed.frontmatter, tags: parsed.tags })
        .toEqual({ type: page.type, title: page.title, compiled_truth: page.compiled_truth, timeline: page.timeline, frontmatter: page.frontmatter, tags: page.slug === 'notes/beta' && page.source === 'default' ? ['kept-tag'] : [] });
      const record = one('pages', l => l.record.slug === page.slug && l.record.source_id === page.source);
      expect({ status: record.status, owner_only: record.owner_only ?? false }).toEqual({ status: page.folder === 'deleted-pages' ? 'deleted' : 'live', owner_only: marksUnknown || page.folder === 'owner-only-pages' });
    }
    const extra = brain.kind === 'shadow' ? ['doomed', 'seeded'].map(slug => `${folder('pages')}/default/notes/${slug}.md`) : [];
    expect(filesOf(out).filter(f => f.endsWith('.md'))).toEqual([...PAGES.map(p => `${folder(p.folder)}/${p.source}/${p.slug}.md`), ...extra, ...(segmented ? [`${folder('pages')}/default/${SEGMENTED.slug}.md`] : [])].sort());
  });

  test.if(segmented)('a page stored in segments is put back together from its newest version', () => {
    const parsed = parseMarkdown(readFileSync(join(out, folder('pages'), 'default', `${SEGMENTED.slug}.md`), 'utf8'), 'x.md');
    expect([parsed.title, parsed.compiled_truth, parsed.timeline]).toEqual([SEGMENTED.title, SEGMENTED.truth.join('').trimEnd(), SEGMENTED.timeline.trimEnd()]);
  });

  test('every other record a user can have written keeps its fields, links and labels', () => {
    const alice = 'people/alice-example';
    expect(one('links', l => l.record.link_type === 'mentions')).toMatchObject({ from_slug: 'notes/beta', to_slug: alice, record: { context: LINK_CONTEXT, link_source: 'manual' } });
    expect(one('links', l => l.record.link_type === 'synthesized_from')).toMatchObject({ from_slug: 'concepts/derived', to_slug: 'notes/secret', owner_only: true });
    expect(one('timeline_entries', () => true)).toMatchObject({ page_slug: alice, record: TIMELINE });
    expect(one('raw_data', () => true)).toMatchObject({ page_slug: alice, record: { source: 'crm', data: RAW_DATA } });
    expect(one('ingest_log', () => true).record).toMatchObject(INGEST);
    expect(one('config', l => l.key_parts?.[0] === 'notes.custom').record).toBe(TEXT);
    expect(one('page_aliases', l => l.key_parts?.[1] === 'ally')).toMatchObject({ key_parts: ['default', 'ally', alice, 'frontmatter'], record: null });
    expect(one('page_versions', l => l.record.compiled_truth === 'Beta text')).toMatchObject({ page_slug: 'notes/beta' });
    expect(one('facts', l => l.record.fact === 'Alice prefers coffee')).toMatchObject({ status: 'active', record: { visibility: 'private', entity_slug: alice, context: TEXT } });
    expect(one('facts', l => l.record.fact === 'Alice lives in Oslo')).toMatchObject({ status: 'withdrawn_or_expired', record: { visibility: 'world' } });
    expect(one('facts', l => l.record.fact === 'Owner-only fact')).toMatchObject({ owner_only: true, record: { source_id: 'secretbox' } });
    expect(one('takes', () => true)).toMatchObject({ status: 'active', page_slug: alice, record: TAKE });
    const { page_slug: _, ...file } = FILE;
    expect(one('files', () => true)).toMatchObject({ page_slug: alice, record: file });
    expect(one('open_loops', l => l.record.status === 'open').record).toMatchObject({ summary: LOOP.summary, evidence: LOOP.evidence, counterparty_email: LOOP.counterpartyEmail });
    expect(one('open_loops', l => l.record.status === 'done').record).toMatchObject({ summary: 'Closed loop', closed_by: 'owner note here' });
    expect(one('loop_suppressions', () => true).key_parts).toEqual(['default', 'sender', 'muted@example.com']);
    expect(one('minion_jobs', () => true).record).toMatchObject({ name: JOB.name, queue: JOB.queue, data: JOB.data });
    expect(recordsOf(out, 'sources').map(l => [l.record.id, l.record.name, l.owner_only ?? false])).toEqual(expect.arrayContaining([['second', 'Second', marksUnknown || 'unknown'], ['secretbox', 'Box', true]]));
  });
});

describe('pages/ in a current brain', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' });
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => {
    await engine.disconnect();
  });

  test('every page imports with its text, title, timeline and frontmatter', async () => {
    const out = join(work, 'import-out'), root = join(out, 'pages', 'default');
    await recoverRustBrain(unpack(NATIVE, 'import'), out);
    for (const file of filesOf(root)) expect(await importFromFile(engine, join(root, file), file, { noEmbed: true })).toMatchObject({ status: 'imported' });
    const alice = await engine.getPage('people/alice-example', { sourceId: 'default' });
    expect({ title: alice!.title, compiled_truth: alice!.compiled_truth, timeline: alice!.timeline, role: alice!.frontmatter.role }).toEqual({ title: PAGES[0].title, compiled_truth: PAGES[0].compiled_truth, timeline: PAGES[0].timeline, role: 'engineer' });
    const hyphens = join(work, 'hyphens');
    mkdirSync(hyphens);
    exportRecords(memoryTable([OPEN, ['Pdefault\0notes/x--y', '{"id":1,"source_id":"default","slug":"notes/x--y","type":"note","title":"X","frontmatter":{},"compiled_truth":"x","timeline":""}']]), hyphens, newSummary(NATIVE.FORMAT as never));
    await importFromFile(engine, join(hyphens, 'pages', 'default', 'notes', 'x--y.md'), 'notes/x--y.md', { noEmbed: true });
    expect((await engine.getPage('notes/x--y', { sourceId: 'default' }))!.compiled_truth).toBe('x');
    expect((await engine.getPage(SEGMENTED.slug, { sourceId: 'default' }))!.compiled_truth).toBe(SEGMENTED.truth.join('').trimEnd());
  });

  test('a claim hashes as the withdrawal ledger of a current brain hashes it', async () => {
    const claims = ['Alice  likes "tea", and v1.0 of it.', '  Ünï\tcode… – İstanbul ΣΑΣ.. ', 'a.b. c', '¿Qué? «sí»\u3000x', '...'];
    for (const claim of claims) {
      const [row] = await engine.executeRaw<{ now: string; first: string }>('SELECT gbrain_fact_fingerprint($1) AS now, gbrain_fact_fingerprint_v1($1) AS first', [claim]);
      expect(claimHashes(claim)).toEqual([row!.now, row!.first]);
    }
  });
});

test('gbrain import takes every page the export puts in pages/, and the manifest lists every other one', async () => {
  const home = join(work, 'cli-home'), out = join(work, 'cli-import'), summary = newSummary(NATIVE.FORMAT as never), long = 'x'.repeat(236);
  mkdirSync(home); mkdirSync(out);
  const importable = ['notes/ok', 'notes/x--y', 'notes/x---y--z', 'notes/y-', 'notes/_u', '_index', 'readme', 'notes/readme', 'notes/a.md', 'notes/a.mdx', 'notes/v1.0.0', 'notes/a..b', 'notes/x.ts', 'notes/ünï', '日本/ノート', 'ops/a', 'raw/a', `notes/${'a'.repeat(200)}`, [...'abcdefghijklmnopqrstuvwxyz'].join('/')];
  const refused = ['notes/-lead', '-lead/x', 'skills/demo/skill', 'work/skills/x', 'skillpack.json', 'index', 'log', 'schema', 'notes/index', 'build/a', 'dist/a', 'vendor/a', 'node_modules/a', '.hidden/a', 'a./b', 'c:d', 'notes/[id]', 'notes/a b', 'Notes/A', 'notes/u\u0308', 'notes/a%20b', 'notes/a?b', "notes/it's", 'companies/aux', 'notes/nul.x', 'con', 'com1/x', `notes/${long}`, Array(33).fill('d').join('/')];
  const odd: Array<[string, boolean, object]> = [
    ['odd/no-title', true, { title: '' }], ['odd/empty', true, { compiled_truth: '' }], ['odd/crlf', true, { compiled_truth: 'a\r\nb' }], ['odd/rule-first', true, { compiled_truth: '---\nfoo: bar\n---\nbody' }],  
    ['odd/zero-byte', false, { compiled_truth: 'a\0b' }],
    ['odd/id-1', true, { title: 'T', compiled_truth: 'same', frontmatter: { id: 'one' } }], ['odd/id-2', false, { title: 'T', compiled_truth: 'same', frontmatter: { id: 'one' } }], ['odd/id-3', true, { title: 'T', compiled_truth: 'other', frontmatter: { id: 'one' } }],
  ];
  // Not public, so in owner-only-pages/, and imported from there. The last one is a copy of a page in pages/.
  const held: Array<[string, boolean, object]> = [['memory/members/m1', true, {}], ['held/quarantine', true, { frontmatter: { quarantine: {} } }], ['held/private', true, { frontmatter: { visibility: 'private' } }], ['held/frontmatter-slug', true, { frontmatter: { slug: 'other/place' } }], ['held/open-fence', false, { compiled_truth: 'x\n<!--- gbrain:facts:begin -->\n| broken' }], ['held/visibility', false, { frontmatter: { visibility: 'Private' } }], ['held/a b', false, { frontmatter: { visibility: 'private' } }], ['odd/id-4', false, { title: 'T', compiled_truth: 'same', frontmatter: { id: 'one', quarantine: {} } }]];
  const pages: Array<[string, object]> = [...[...importable, ...refused].map((slug): [string, object] => [slug, {}]), ...[...odd, ...held].map(([slug, , more]): [string, object] => [slug, more])];
  exportRecords(memoryTable([OPEN, ...pages.map(([slug, more], i) => [`Pdefault\0${slug}`, JSON.stringify({ id: i + 1, source_id: 'default', slug, type: 'note', title: slug, frontmatter: {}, compiled_truth: `body of ${slug}`, timeline: '', tags: [], ...more })] as [string, string])]), out, summary);
  expect(summary.pages).toEqual({ live: pages.length - held.length, owner_only: held.length, deleted: 0, deleted_owner_only: 0, unproven: 5 });
  const gbrain = async (...args: string[]): Promise<string> => { const run = await runCli(args, { home, cwd: home, timeoutMs: 110_000 }); expect(run.exitCode, run.stderr).toBe(0); return run.stdout; };
  await gbrain('init', '--pglite', '--no-embedding');
  const reports: Array<{ skipped: number; errors: number; imported: number }> = [];
  for (const folder of ['pages', 'owner-only-pages']) reports.push(JSON.parse(await gbrain('import', join(out, folder, 'default'), '--source', 'default', '--no-embed', '--json')));
  const inBrain = (JSON.parse(await gbrain('list', '--json', '--limit', '500')) as Array<{ slug: string }>).map(p => p.slug), listed = summary.pages_by_id.map(p => p.slug);
  expect([...inBrain, ...listed].sort()).toEqual(pages.map(([slug]) => slug).sort());
  expect(reports.map(r => [r.skipped, r.errors, r.imported])).toEqual([[0, 0, inBrain.length - 4], [0, 0, 4]]);
  expect(listed.sort()).toEqual([...refused, ...[...odd, ...held].filter(([, ok]) => !ok).map(([slug]) => slug)].sort());
}, 120_000);

describe('what it cannot read', () => {
  const failure = async (run: () => Promise<unknown>): Promise<string | undefined> => { try { await run(); return undefined; } catch (e) { return (e as { code?: string }).code; } };
  const nothingLeft = (out: string): void => { expect(existsSync(out)).toBe(false); expect(existsSync(`${out}.partial`)).toBe(false); };

  test('an unknown record type, or a known one in an unknown form, is kept as bytes and the export is not complete', () => {
    const root = join(work, 'unknown'), summary = newSummary(NATIVE.FORMAT as never);
    mkdirSync(root);
    exportRecords(memoryTable([['Snotes', '{"id":"notes"}'], ['?new', 'x'], [Buffer.from([0x46, 0x7F, 1]), '{}'], [Buffer.from([0x6E, 0, 0, 0, 0, 0, 0, 0, 1]), Buffer.from([1, 2, 255])]]), root, summary);
    expect({ complete: summary.complete, records: summary.records, exported: summary.exported }).toEqual({ complete: false, records: 4, exported: { sources: 1 } });
    expect(summary.unreadable.map(u => [u.kind, u.key_hex])).toEqual([['unknown', '3f6e6577'], ['unknown', '467f01'], ['ingest_log', '6e0000000000000001']]);
    expect(readFileSync(join(root, 'records', 'unreadable.jsonl'), 'utf8').trimEnd().split('\n').map(l => JSON.parse(l).value_base64)).toEqual(['eA==', 'e30=', 'AQL/']);
  });

  test('a page whose stored segments are gone is named, and its record is still exported', () => {
    const root = join(work, 'segments-gone'), summary = newSummary(NATIVE.FORMAT as never), id = Buffer.from([0, 0, 0, 0, 0, 0, 0, 7]);
    mkdirSync(root);
    exportRecords(memoryTable([OPEN, ['Pdefault\0notes/a', '{"id":7,"source_id":"default","slug":"notes/a","type":"note","title":"A","frontmatter":{},"compiled_truth":"","timeline":""}'], [Buffer.concat([Buffer.from([0x62, 5]), id]), '{"body_storage":"segmented","body_generation":1,"body_bytes":9}']]), root, summary);
    expect([summary.complete, summary.exported.pages, summary.pages.live, summary.unreadable.map(u => u.reason)]).toEqual([false, 1, 0, ['notes/a: the page body is incomplete']]);
  });

  test('a page whose slug is no safe or free file name is kept by its id, inside the export', () => {
    const root = join(work, 'names'), summary = newSummary(NATIVE.FORMAT as never), slugs = ['a', 'a.md/b', '../../escaped', 'c:d', 'build/notes', 'notes/x--y', 'notes/x--y.md'];
    mkdirSync(root);
    exportRecords(memoryTable([OPEN, ...slugs.map((slug, i) => [`Pdefault\0${slug}`, JSON.stringify({ id: i + 1, source_id: 'default', slug, type: 'note', title: slug, frontmatter: {}, compiled_truth: `body ${i}`, timeline: '' })] as [string, string])]), root, summary);
    expect([summary.complete, summary.pages.live]).toEqual([true, 7]);
    const files = filesOf(join(root, 'pages')), byId = files.filter(f => f.startsWith('_by-id/'));
    expect([files.length, byId.length]).toEqual([7, 5]);
    expect(summary.pages_by_id.map(p => p.file).sort()).toEqual(byId.map(f => `pages/${f}`).sort());
    expect(byId.map(f => parseMarkdown(readFileSync(join(root, 'pages', f), 'utf8'), f).slug).sort()).toEqual(slugs.filter(s => files.includes(`default/${s}.md`) === false).sort());
    expect(existsSync(join(work, 'escaped.md'))).toBe(false);
  });

  test('a source id that is no folder name cannot place a page outside the export', () => {
    const root = join(work, 'sources'), summary = newSummary(NATIVE.FORMAT as never), page = (id: number, source_id: string) => [`P${source_id}\0a`, JSON.stringify({ id, source_id, slug: 'a', type: 'note', title: 'A', frontmatter: {}, compiled_truth: 'x', timeline: '' })] as [string, string];
    mkdirSync(root);
    exportRecords(memoryTable([['S..', '{"id":"..","config":{}}'], page(1, '../../outside'), page(2, '..'), page(3, 'a/../../../outside')]), root, summary);
    expect([summary.complete, filesOf(join(root, 'pages')), filesOf(join(root, 'owner-only-pages'))]).toEqual([true, ['_by-id/_other/2.md'], ['_by-id/_other/1.md', '_by-id/_other/3.md']]);
    expect(existsSync(join(work, 'outside'))).toBe(false);
  });

  const u64be = (id: number): Buffer => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(id)); return b; };
  const pageRows = (id: number, source: string, slug: string, more: Record<string, unknown> = {}): Array<[string | Buffer, string]> => [
    [`P${source}\0${slug}`, JSON.stringify({ id, source_id: source, slug, type: 'note', title: slug, frontmatter: {}, compiled_truth: slug, timeline: '', ...more })], [Buffer.concat([Buffer.from('I'), u64be(id)]), `P${source}\0${slug}`]];
  const exported = (name: string, rows: Array<[string | Buffer, string | Buffer]>) => {
    const root = join(work, name), summary = newSummary(NATIVE.FORMAT as never);
    mkdirSync(root);
    exportRecords(memoryTable(rows), root, summary);
    return { root, summary, lines: (type: string) => recordsOf(root, type) };
  };
  const fact = (id: number, text: string, more: Record<string, unknown> = {}): [Buffer, string] => [Buffer.concat([Buffer.from([0x46, 0x01]), u64be(id)]), JSON.stringify({ id, source_id: 'default', fact: text, visibility: 'world', entity_slug: 'people/a', source_markdown_slug: 'notes/a', expired_at_us: null, valid_until_us: null, ...more })];
  const withdrawal = (text: string, subject: string, which = 0): [Buffer, string] => [Buffer.concat([Buffer.from([0x74, 0x01]), Buffer.from(['default', 'world', subject, claimHashes(text)[which]].join('\0'))]), '{"withdrawn_at_us":1}'];

  test('a fact is active only when nothing in the brain says otherwise', () => {
    const status = Object.fromEntries(exported('fact-status', [
      OPEN, ['Sother', '{"id":"other","config":{}}'],
      ...pageRows(1, 'default', 'notes/a'), ...pageRows(2, 'default', 'notes/gone', { deleted_at_us: 5 }), ...pageRows(3, 'default', 'notes/aside', { frontmatter: { quarantine: {} } }), ...pageRows(4, 'default', 'people/a'),
      fact(1, 'still true'), fact(2, 'expired', { expired_at_us: 1 }), fact(3, 'ended', { valid_until_us: 1 }), fact(4, 'ends later', { valid_until_us: 9e15 }),
      fact(5, 'Withdrawn, by name.'), withdrawal('withdrawn by name', 'people/a'), fact(6, 'first hash'), withdrawal('first hash', '*', 1), fact(7, 'other subject'), withdrawal('other subject', 'people/b'),
      fact(8, 'gone page', { source_markdown_slug: 'notes/gone' }), fact(9, 'derived from gone', { source_markdown_slug: null }), ['h\x0Afacts\x009\0pages\0default:notes/gone', '{}'], fact(10, 'aside', { source_markdown_slug: 'notes/aside' }),
      fact(11, 'queued'), ['h\x0Cfacts\x0011', '{}'], fact(12, '\u24B6 circled'), fact(13, 'no page', { entity_slug: 'bob' }), withdrawal('no page', 'people/b'), fact(21, 'about someone with no page', { entity_slug: 'bob' }), fact(22, 'page never there', { source_markdown_slug: 'notes/never' }),
      fact(14, 'read from a', { source_session: 'sync:notes/a.md' }), fact(15, 'read from a page since renamed', { source_session: 'sync:notes/old.md' }),
      fact(16, 'context names a deleted page', { source: 'sync:import', context: ' notes/gone.md extra' }), fact(17, 'context of a person', { source: 'user', context: 'notes/gone' }),
      fact(18, 'renamed, then deleted', { source_session: 'sync:notes/first.md' }), ['k\x06default\0notes/first\0notes/gone', ''], fact(19, 'renamed', { source_session: 'put_page:notes/second' }), ['k\x01default\0notes/second', '{"canonical_slug":"notes/a"}'],
      fact(20, 'renamed to a page that is gone', { source_session: 'sync:notes/a' , source_markdown_slug: 'people/a', source_id: 'other', entity_slug: null }), ...pageRows(5, 'other', 'notes/a'), ['k\x06other\0notes/a\0notes/missing', ''],
    ]).lines('facts').map(l => [l.record.id, l.status]));
    const gone = 'withdrawn_or_expired';
    expect(status).toEqual({ 1: 'active', 2: gone, 3: gone, 4: 'active', 5: gone, 6: gone, 7: 'active', 8: gone, 9: gone, 10: 'unconfirmed', 11: 'unconfirmed', 12: 'unconfirmed', 13: gone, 14: 'active', 15: 'unconfirmed', 16: gone, 17: 'active', 18: gone, 19: 'active', 20: 'unconfirmed', 21: 'unconfirmed', 22: 'unconfirmed' });
  });

  test('a take follows its page: only one whose page is still live and trusted is active', () => {
    const take = (id: number, page_id: number, active = true): [Buffer, string] => [Buffer.concat([Buffer.from([0x41, 0x01]), u64be(id)]), JSON.stringify({ id, page_id, claim: 'c', active })];
    const { lines } = exported('take-status', [
      OPEN,
      ...pageRows(1, 'default', 'notes/a'), ...pageRows(2, 'default', 'notes/gone', { deleted_at_us: 5 }), ...pageRows(3, 'default', 'notes/aside', { frontmatter: { quarantine: {} } }), ...pageRows(4, 'default', 'notes/queued'), ['h\x0Cpages\x004', '{}'],
      take(1, 1), take(2, 1, false), take(3, 2), take(4, 2, false), take(5, 3), take(6, 4), take(7, 99), take(8, 1), ['h\x0Ctakes\x008', '{}'],
    ]);
    const gone = 'withdrawn_or_expired from a deleted page', aside = 'unconfirmed its page was set aside or waiting to be read again';
    expect(Object.fromEntries(lines('takes').map(l => [l.record.id, [l.status, l.status_reason].filter(Boolean).join(' ')]))).toEqual({ 1: 'active', 2: 'inactive', 3: gone, 4: 'inactive', 5: aside, 6: aside, 7: gone, 8: aside });
  });

  type Row = [string | Buffer, string | Buffer];
  const key = (tag: number[], ...rest: Array<string | Buffer>): Buffer => Buffer.concat([Buffer.from(tag), ...rest.map(r => Buffer.from(r as string))]);
  const source = (id: string, config: object = {}): Row => [`S${id}`, JSON.stringify({ id, config })];
  const row = (tag: number[], id: number, record: object): Row => [key(tag, u64be(id)), JSON.stringify({ id, source_id: 'default', ...record })];
  const take = (id: number, page_id: number, more: object = {}): Row => row([0x41, 0x01], id, { page_id, claim: 'c', holder: 'world', active: true, ...more });
  const entry = (id: number, page_id: number, more: object = {}): Row => row([0x45], id, { page_id, event_page_id: null, summary: 's', ...more });
  const factsTable = (rows: string[][]): string => `<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n${rows.map(([n, claim, visibility]) => `| ${n} | ${claim} | fact | 1.0 | ${visibility} | medium |  |  |  |  |\n`).join('')}<!--- gbrain:facts:end -->`;
  const madeFrom = (derived: string, input: string): Row => [`h\x0A${derived.replace('/', '\0')}\0${input.replace('/', '\0')}`, '{}'];
  /** Everything an export presents as public or as current: labels, statuses, and the names of the Markdown files outside the owner-only folders. */
  const open = ({ root, lines }: ReturnType<typeof exported>): Set<string> => new Set([
    ...['pages', 'facts', 'takes', 'timeline_entries'].flatMap(type => lines(type).flatMap(l => [...(l.owner_only === false ? [`${type}/${l.record.id} is public`] : []), ...(l.status === 'active' ? [`${type}/${l.record.id} is active`] : [])])),
    ...filesOf(root).filter(f => /^(deleted-)?pages\//.test(f)).map(f => `${f} is a public file`)]);

  /** Every type but `pages`, the only one this script may call public. */
  const NEVER_PUBLIC = `facts takes timeline_entries guest_sources reason_purge_tombstones secret_store secret_store_occurrence people_promotion_receipts synthesis_evidence take_grade_cache take_horizons take_nudge_log take_proposals extract_rollup_7d
    page_embedding_budget config open_loops fact_relink_attempts page_purges page_facts_reconcile fact_purges take_purges loop_suppressions code_edges write_requests chunks links store_metadata ontology contradiction_runs contradiction_cache
    link_edge_proposals sources page_versions local_writers dream_verdicts eval_candidates eval_capture_failures decide_state decide_spend decide_receipts decide_calibrations calibration_profiles decide_proposals decide_review_proposals
    decide_review_queue decide_sweep_deferred search_telemetry mcp_request_log mcp_request_log_rollup retrieval_events retrieval_event_pages retrieval_event_links retrieval_feedback retrieval_weights budget_ledger budget_reservations
    chat_usage_log context_volunteer_events chronicle_page_state chronicle_judge_reservations access_read_log migration_impact_log page_body_segment_texts page_body_manifest page_body_stagings page_body_derivations page_body_state
    page_body_purge_sweeps persistence_counters op_checkpoints persistence_topology_changes persistence_effects op_checkpoint_paths sync_notifier persistence_worktrees persistence_worktree_refreshes page_extraction dream_synthesis_completions
    code_traversal_cache derived_generations derived_generation_items derived_generation_attempts derived_generation_valve derived_generation_activations derivation_inputs needs_rederive entity_identities identity_reviews slug_aliases page_aliases
    contextual_retrieval_state slug_rename_history minion_jobs minion_inbox cycle_locks minion_attachments wake_watches wake_forgets wake_terms wake_crons wake_cron_runs subagent_messages subagent_tool_executions mcp_spend_reservations
    lease_pressure mcp_spend_log oauth_clients access_tokens oauth_tokens oauth_codes oauth_grant_audit pinned_questions ingest_log page_retrievals link_records raw_data files salience fact_withdrawals write_gate_receipts write_gate_holds
    trust_proposals belief_events belief_lifetimes belief_redactions page_label_guards trust_allow_rules access_members access_groups access_group_members access_member_links shared_skill_members shared_skill_batches shared_skill_policies
    shared_skill_policy_audit shared_skill_heads shared_skill_revisions shared_skill_leases shared_skill_packs shared_skill_token_secret session_state access_policy_state access_folder_rules access_pending_coverage access_policy_revisions
    access_rule_stamps access_migrations page_extraction_state guest_marks guest_promotions`.split(/\s+/);

  test('every record type is handled: only a page is ever called public, and a new type fails here until someone decides', () => {
    const types = [...TYPES].filter((type): type is [string, string] => type[1] !== null);
    expect([...new Set(types.map(([, name]) => name))].sort()).toEqual(['pages', ...NEVER_PUBLIC].sort());
    for (const [prefix, type] of types.filter(([, name]) => name !== 'pages')) {
      const names = (id: number, from: string): object => ({ source_id: from, page_id: id, pageId: id, fact_id: id, take_id: id, from_page_id: id, to_page_id: id, page_slug: id === 1 ? 'open' : 'boxed' });
      // Keyed by what the type is keyed by does not matter here: a page id, and for the three link tables the letter that tells them apart.
      const keyed = (id: number): Buffer => key([...Buffer.from(prefix, 'hex')], ...(type.startsWith('belief_') ? ['\0'] : type === 'link_records' ? [`${id === 1 ? 'default' : 'box'}\0R`] : []), u64be(id));
      const rows = (id: number, from: string): Row[] => [OPEN, source('box', { owner_only: true }), ...pageRows(1, 'default', 'open'), ...pageRows(2, 'box', 'boxed'), [`k\x01default\0x\0y`, ''],
        ...(type === 'config' || type === 'store_metadata' ? [[key([...Buffer.from(prefix, 'hex')], 'name'), 'value'] as Row] : [[keyed(id), JSON.stringify({ id, ...names(id, from) })] as Row])];
      const labelled = (id: number, from: string): unknown[] => { const out = exported(`type-${type}-${id}`, rows(id, from)); expect([type, out.summary.unreadable]).toEqual([type, []]); return filesOf(join(out.root, 'records')).filter(f => !/^(pages|index-entries)\.jsonl$/.test(f)).flatMap(f => out.lines(f.replace('.jsonl', '')).map(l => l.owner_only)); };
      const named = labelled(1, 'default'), ofBox = labelled(2, 'box');
      expect([type, named.length > 0 && named.every(label => label === 'unknown' || label === true), ofBox.includes(false), ofBox.includes(true)]).toEqual([type, true, false, true]);
    }
  });

  /**
   * A brain where each row named here depends on one page (`target`) in its own way, and on nothing else that could fail. The
   * page is in the rows' own source, or in another one for the ways that can name one there. A page made from something is
   * never public, wherever its origin is; a fact or take can still be active.
   */
  function dependants(from: 'default' | 'other'): { rows: Map<string, Row[]>; dependent: string[] } {
    const rows = new Map<string, Row[]>(), dependent: string[] = [], slug = 'notes/target', elsewhere = from !== 'default';
    const add = (type: string, id: number, own: Row[], links: Row[], anywhere: boolean): void => {
      if (elsewhere && !anywhere) return;
      rows.set(`${type}/${id}`, [...own, ...links]);
      dependent.push(`${type}/${id}`);
    };
    rows.set('sources', [OPEN, source('other'), source('third')]);
    rows.set('target', pageRows(1, from, slug));
    // The rows a page can be made from through another row, on the same page.
    rows.set('facts/2', [fact(2, 'on the target', { source_id: from, entity_slug: null, source_markdown_slug: slug })]);
    rows.set('takes/2', [take(2, 1)]);
    rows.set('timeline_entries/2', [entry(2, 1)]);
    rows.set('renames', [[`k\x01${from}\0notes/alias`, JSON.stringify({ canonical_slug: slug })], [`k\x06${from}\0notes/old\0${slug}`, ''], [`k\x06${from}\0notes/older\0notes/reused`, ''], [`k\x06${from}\0notes/reused\0${slug}`, ''], ...pageRows(5, from, 'notes/reused')]);
    rows.set('fine', [...pageRows(3, 'third', 'fine'), fact(3, 'fine', { source_id: 'third', entity_slug: null, source_markdown_slug: 'fine' })]);
    rows.set('clean', pageRows(4, 'default', 'clean'));
    let id = 10;
    const page = (links: (row: string, slug: string) => Row[], anywhere: boolean, more: Record<string, unknown> = {}): void => { id++; add('pages', id, pageRows(id, 'default', `made/${id}`, more), links(`pages/${id}`, `default:made/${id}`), anywhere); };
    const lineage = ['pages/1', 'pages/0001', `pages/000000000000000001`, `pages/${from}:${slug}`, `pages/${from}:notes/old`, `pages/${from}:notes/older`, `pages/${from}:notes/reused`, 'facts/2', 'facts/002', 'takes/2', 'timeline_entries/2'];
    for (const input of lineage) {
      page(row => [madeFrom(row, input)], true);
      page(row => [madeFrom(row.replace('/', '/000'), input)], true);
      page((_, name) => [madeFrom(`pages/${name}`, input)], true);
      page(row => [madeFrom(row, 'pages/4'), madeFrom(row, input), madeFrom(row, 'pages/3')], true);
      id++; add('facts', id, [fact(id, 'derived', { entity_slug: null, source_markdown_slug: 'clean' })], [madeFrom(`facts/${id}`, input)], true);
      id++; add('takes', id, [take(id, 4)], [madeFrom(`takes/${id}`, input)], true);
      id++; add('timeline_entries', id, [entry(id, 4)], [madeFrom(`timeline_entries/${id}`, input)], true);
    }
    page(row => [[key([0x4C], u64be(id)), JSON.stringify({ id, from_page_id: id, to_page_id: 1, link_source: 'concept-provenance', link_type: 'synthesized_from' })]], true, { type: 'concept', frontmatter: { synthesized_by: 'dream', visibility: 'world' } });
    for (const name of [slug, `${slug}.md`, 'notes/alias', 'notes/old', 'notes/older', 'notes/reused']) for (const frontmatter of [{ derived_from: name }, { derived_from: ['clean', name] }, { source_slug: name }, { captured_via: 'life-chronicle:meeting', event: { depth: name } }]) page(() => [], false, { frontmatter });
    for (const names of [{ source_markdown_slug: slug }, { entity_slug: slug }, { source_session: `put_page:${slug}` }, { source_session: `sync:${slug}.md` }, { source_session: 'sync:notes/alias.md' }, { source_session: 'sync:notes/old' }, { source: 'mcp:put_page', context: `${slug} — said` }, { source_session: 'sync:notes/older' }, { source_session: 'sync:notes/reused.md' }, { source: `life-chronicle:event:${slug}` }, { attributed_to: slug }]) {
      id++; add('facts', id, [fact(id, 'names it', { entity_slug: null, source_markdown_slug: 'clean', ...names })], [], false);
    }
    id++; add('facts', id, [fact(id, 'only about it', { source: 'user_said', entity_slug: slug, source_markdown_slug: null })], [], false);
    for (const names of [{ holder: slug }, { source: `${slug}.md` }, { resolved_source: slug }]) { id++; add('takes', id, [take(id, 4, names)], [], false); }
    const taint = (input: object): Record<string, unknown> => ({ write_origin: { channel: 'cli:x', taint_inputs: [input] } });
    page(() => [], true, taint({ table: 'pages', id: 1 }));
    page(() => [], true, taint({ table: 'pages', id: `${from}:${slug}` }));
    id++; add('facts', id, [fact(id, 'tainted', { entity_slug: null, source_markdown_slug: 'clean', ...taint({ table: 'facts', id: 2 }) })], [], true);
    id++; add('takes', id, [take(id, 4, { trust: taint({ table: 'pages', id: '01' }) })], [], true);
    id++; add('timeline_entries', id, [entry(id, 4, { source: `life-chronicle:event:${slug}` })], [], false);
    id++; add('timeline_entries', id, [entry(id, 4, taint({ table: 'takes', id: 2 }))], [], true);
    id++; add('takes', id, [take(id, 1)], [], true);
    id++; add('takes', id, [take(id, 4), fact(1000 + id, 'consolidated', { source_id: from, entity_slug: null, source_markdown_slug: slug, consolidated_into: id })], [], true);
    id++; add('timeline_entries', id, [entry(id, 1)], [], true);
    id++; add('timeline_entries', id, [entry(id, 4, { event_page_id: 1 })], [], true);
    return { rows, dependent };
  }

  for (const from of ['default', 'other'] as const) test(`nothing that depends on a page that is gone or private is public or active (the page is in ${from === 'default' ? 'the same source' : 'another source'})`, () => {
    const slug = 'notes/target', { dependent } = dependants(from), run = (change: (rows: Map<string, Row[]>) => void, name: string): ReturnType<typeof exported> => { const { rows } = dependants(from); change(rows); return exported(`dep-${from}-${name}`, [...rows.values()].flat()); };
    const activeOnes = (seen: Set<string>): string[] => dependent.filter(row => seen.has(`${row} is active`)), publicOnes = (seen: Set<string>): string[] => dependent.filter(row => seen.has(`${row} is public`) || seen.has(`pages/default/made/${row.split('/')[1]}.md is a public file`));
    const statusRows = dependent.filter(row => /^(facts|takes)/.test(row)), control = open(run(() => {}, 'control'));
    expect([activeOnes(control), publicOnes(control), control.has('pages/1 is public')]).toEqual([statusRows, [], true]);
    expect(dependent.length).toBeGreaterThan(from === 'default' ? 120 : 80);
    const page = (more: object) => (rows: Map<string, Row[]>): void => { rows.set('target', pageRows(1, from, slug, more as Record<string, unknown>)); };
    const also = (...more: Row[]) => (rows: Map<string, Row[]>): void => { rows.set('more', more); };
    const config = (settings: object) => (rows: Map<string, Row[]>): void => { rows.set('sources', [...(from === 'default' ? [source('default', settings), source('other')] : [OPEN, source('other', settings)]), source('third')]); };
    type Breaks = Record<string, (rows: Map<string, Row[]>) => void>;
    const gone: Breaks = {
      'the page is gone': rows => { rows.delete('target'); },
      'the page is gone and its id is still listed': rows => { rows.set('target', pageRows(1, from, slug).slice(1)); },
      'the brain has a page record that cannot be read': rows => { rows.set('target', [[`P${from}\0${slug}`, '[]']]); },
      'its source is gone': rows => { rows.set('sources', [source('third'), ...(from === 'default' ? [] : [OPEN])]); },
      'it is marked, and gone': rows => { rows.delete('target'); rows.set('more', [['Mowner_only_mark/pages/1', '1']]); },
      'it was set aside': page({ frontmatter: { quarantine: {} } }),
      'it was made from a page that is gone': also(madeFrom('pages/1', 'pages/9999')),
      'it was made from a name that is gone': also(madeFrom('pages/1', 'pages/default:missing')),
      'it was made from something of an unknown kind': also(madeFrom('pages/1', 'files/3')),
      'its lineage cannot be read': also(['h\x0Apages\x001\0pages', '{}']),
      'it was made from a gone page that was made from a private one': also(madeFrom('pages/1', 'pages/default:prior'), madeFrom('pages/default:prior', 'pages/9998'), ['Mowner_only_mark/pages/9998', '1']),
    };
    // These say who may read the page, not whether what it says still holds: what depends on it can stay active.
    const hidden: Breaks = {
      'its source is owner-only': config({ owner_only: true }),
      'its source is owner-only, as text': config({ owner_only: 'true' }),
      'its source is of a private kind': config({ kind: 'imessage' }),
      'its source holds notes of guests': config({ guest: true }),
      'its source has a guest record': also([`0${from}`, '{"writers":[]}']),
      'its source has folder rules': also([`z\x02${from}\0r1`, '{"prefix":"notes"}']),
      'its source has a folder rule not yet applied': also([`z\x03${from}\0notes\0pending`, '{}']),
      'a restore set owner-only settings aside': also(['Crestore.r1.detached_execution', JSON.stringify({ sources: [{ id: from, config: { owner_only: true } }] })]),
      'the brain has settings a restore set aside that cannot be read': also(['Crestore.r1.detached_execution', '{}']),
      'it is marked': also(['Mowner_only_mark/pages/1', '1']),
      'the brain has a global mark': also(['Mowner_only_mark/global/x', '1']),
      'the brain is a shadow copy': also(['Mshadow_seed', '1']),
      'it is private': page({ frontmatter: { visibility: 'private' } }),
      'its visibility is a word nobody knows': page({ frontmatter: { visibility: 'team' } }),
      'it is confidential': page({ frontmatter: { confidentiality: 'Secret' } }),
      'it names its readers': page({ frontmatter: { readable_by: ['member:a'] } }),
      'the brain has a link that cannot be read': also([key([0x4C], u64be(1), u64be(9)), '[]']),
      'it is a pinned question': page({ frontmatter: { pinned_question: 'q' } }),
      'it holds a private fact': page({ compiled_truth: factsTable([['1', 'x', 'private']]) }), 'its facts table names a page': page({ compiled_truth: factsTable([['1', 'x', 'world']]).replace('|  |  |\n', '| notes/other |  |\n') }), 'its facts table was read from a page': page({ compiled_truth: factsTable([['1', 'x', 'world']]).replace('|  |  |\n', '| mcp:put_page | notes/other — said |\n') }),
      'it holds a take': page({ compiled_truth: 'a\n<!--- gbrain:takes:begin -->\n' }),
      'a derivation published it': also([key([0x68, 0x03], u64be(1), slug), '{}']), 'it was written by a derivation': page({ write_origin: { channel: 'derive:synthesize' } }), 'it says it was made from too many rows to list': page({ write_origin: { channel: 'cli', taint_inputs: [], taint_inputs_truncated: true } }), 'it was inferred': page({ write_origin: { channel: 'mcp:put_page', content_origin: 'inferred' } }), 'it has a field nobody knows': page({ made_of: 'x' }),
      'it has an empty pinned question': page({ frontmatter: { pinned_question: null } }), 'its frontmatter names a page': page({ frontmatter: { related: ['[[people/bob]]'] } }), 'its frontmatter says it was generated': page({ frontmatter: { meta: { Dream_generated: true } } }),
      'it is an atom': page({ type: 'atom' }),
      'it is an atom, shared, with no origin': page({ type: 'atom', frontmatter: { visibility: 'world' } }),
      'its frontmatter cannot be read': page({ frontmatter: null }),
      'it belongs to another source than its key says': page({ source_id: 'third' }),
      'it was synthesized from nothing that is recorded': page({ frontmatter: { synthesized_by: 'dream', visibility: 'world' } }),
      'its origin has a form nobody knows': page({ frontmatter: { derived_from: { slug: 'clean' } } }),
      'it is an event with no origin': page({ frontmatter: { captured_via: 'life-chronicle:x' } }),
      'it was synthesized from takes': also([key([0x41, 0x03], u64be(1), u64be(4), u64be(1)), '{}']),
      'it is a note of a guest': also([key([0x7E, 0x67], u64be(1)), '{}']),
      'the owner kept it from a guest': also([key([0x7E, 0x70], u64be(77), `${from}\0${slug}`), '{}']),
    };
    for (const [name, change] of Object.entries({ ...gone, ...hidden })) {
      const out = run(change, name.replaceAll(/\W/g, '-')), seen = open(out), whole = name.startsWith('the brain');
      expect([name, publicOnes(seen), [...seen].filter(line => /^pages\/1 is|target\.md is/.test(line)), name in gone ? activeOnes(seen) : []]).toEqual([name, [], [], []]);
      expect([name, seen.has('pages/3 is public') && seen.has('facts/3 is active')]).toEqual([name, !whole]);
      // What is known to be private says so on everything that depends on it, not only that it is unknown.
      if (/^it is (private|marked|confidential)$|owner-only$/.test(name)) expect([name, dependent.filter(row => { const [type, id] = row.split('/'); return out.lines(type!).find(l => l.record.id === Number(id))!.owner_only !== true; })]).toEqual([name, []]);
    }
  });

  test('a deleted page that only the owner could read has its own folder', () => {
    const { root, summary } = exported('deleted-boxed', [OPEN, ['Sbox', '{"id":"box","config":{"owner_only":true}}'], ...pageRows(1, 'default', 'gone', { deleted_at_us: 5 }), ...pageRows(4, 'default', 'gone-too', { deleted_at_us: 5 }), ...pageRows(2, 'box', 'gone', { deleted_at_us: 5 }), ...pageRows(3, 'box', 'here')]);
    expect(summary.pages).toEqual({ live: 0, owner_only: 1, deleted: 2, deleted_owner_only: 1, unproven: 0 });
    expect(filesOf(root).filter(f => f.endsWith('.md'))).toEqual(['deleted-pages/default/gone-too.md', 'deleted-pages/default/gone.md', 'owner-only-deleted-pages/box/gone.md', 'owner-only-pages/box/here.md']);
  });

  test('a proposed link change and a page label guard are read, and name their pages', () => {
    const { summary, lines } = exported('edge-proposals', [...pageRows(1, 'default', 'a'), ...pageRows(2, 'default', 'b', { deleted_at_us: 5 }), [Buffer.concat([Buffer.from([0x51, 0x04]), u64be(1)]), '{"id":1,"source_id":"default","from_page_id":1,"a_to_page_id":2,"b_to_page_id":1,"link_type":"works_at"}'],
      [Buffer.concat([Buffer.from([0x51, 0x05]), u64be(1), u64be(2), u64be(1), Buffer.from('works_at\0hash')]), '1'], [Buffer.concat([Buffer.from([0x74, 0x0E]), u64be(1)]), '{"tier":"trusted","set_at_us":1}']]);
    expect([summary.complete, summary.exported.link_edge_proposals, summary.index_entries]).toEqual([true, 1, 3]);
    expect(lines('link_edge_proposals')[0]).toMatchObject({ from_slug: 'a', a_to_slug: 'b', a_to_deleted: true, b_to_slug: 'a' });
    expect(lines('page_label_guards')[0]).toMatchObject({ page_slug: 'a' });
  });

  test('a page is held back when a row on it was made from something, marked, or cannot be shown to every reader', () => {
    let n = 0;
    /** Whether the page the rows are on is public. */
    const isOpen = (...more: Row[]): boolean => open(exported(`on-page-${n++}`, [OPEN, ...pageRows(1, 'default', 'clean'), ...pageRows(2, 'default', 'gone', { deleted_at_us: 5 }), ...pageRows(3, 'default', 'people/a'), ...more])).has('pages/default/clean.md is a public file');
    const f = (more: object = {}): Row => fact(7, 'x', { source_markdown_slug: 'clean', ...more }), e = (more: object = {}): Row => entry(7, 1, more), t = (more: object = {}): Row => take(7, 1, more);
    expect([isOpen(f(), e(), t()), isOpen(f({ visibility: 'private' }), madeFrom('facts/7', 'pages/2'))]).toEqual([true, true]);
    for (const own of [f(), e(), t()]) expect(isOpen(own, own[1] === f()[1] ? madeFrom('facts/7', 'pages/3') : own[1] === e()[1] ? madeFrom('timeline_entries/7', 'pages/3') : madeFrom('takes/7', 'pages/3'))).toBe(false);
    for (const row of ['facts/7', 'takes/7', 'timeline_entries/7']) expect([row, isOpen(f(), e(), t(), [`Mowner_only_mark/${row}`, '1'])]).toEqual([row, false]);
    expect([f({ source_session: 'sync:people/a' }), f({ source: 'sync:import', context: 'people/missing.md x' }), f({ attributed_to: 'people/a' }), f({ made_of: 1 }), e({ event_page_id: 3 }), e({ source: 'life-chronicle:event:people/a' }), e({ source: 'notes/missing' }), t({ source: 'people/a.md' }), t({ trust: { write_origin: { channel: 'derive:takes_fence' } } }), e({ write_origin: { channel: 'cli', taint_inputs: [] , taint_inputs_truncated: true } })].map(row => isOpen(row))).toEqual(Array(10).fill(false));
  });

  test('a withdrawn fact does not come back with its page', async () => {
    const home = join(work, 'withdrawn-home'), slug = 'people/a', gone = ['was forgotten', 'was forgotten by its first hash', 'was forgotten everywhere', 'was replaced in its record', 'has Ⓐ in it'], cut = 'was purged', stays = ['is still true', 'is forgotten about someone else'];
    const rows = (visibility: string): string[][] => [...gone, cut, ...stays].map((claim, i) => [String(i + 1), `Ambermarble ${claim}`, visibility]);
    const ledger = (claim: string, subject: string, which = 0): Row => withdrawal(`Ambermarble ${claim}`, subject, which), page = (id: number, name: string, body: string): Row[] => pageRows(id, 'default', name, { compiled_truth: body });
    const purge = (visibility: string): Row => [key([0x46, 0x0F], ['default', visibility, slug, claimHashes(`Ambermarble ${cut}`)[0], ''].join('\0')), '{"purged_at_us":1750000000000000}'];
    const { root, summary, lines } = exported('withdrawn-page', [OPEN, ...page(1, slug, `Intro\n\n## Facts\n\n${factsTable(rows('world'))}\n\nEnd`), ...page(2, 'people/b', factsTable([['1', 'Ambermarble b', 'world']])), ...page(3, 'people/c', factsTable([['1', 'Ambermarble c', 'private']])), ...page(4, 'people/d', factsTable([['1', '~~Ambermarble d~~', 'world']])),
      ledger(gone[0]!, slug), ledger(gone[1]!, slug, 1), ledger(gone[2]!, '*'), ledger(stays[1]!, 'people/b'), purge('world'), fact(1, `Ambermarble ${gone[3]}`, { entity_slug: slug, source_markdown_slug: slug, expired_at_us: 1750000000000000 })]);
    // A page that shows a private or withdrawn row is not public, though the row is marked in its table.
    expect(open({ root, summary, lines })).toEqual(new Set(['pages/2 is public', 'pages/default/people/b.md is a public file']));
    expect(summary.withdrawn_facts_struck).toEqual([{ id: 1, source_id: 'default', slug, facts: 6 }]);
    expect(lines('pages').find(l => l.record.id === 1)!.record.compiled_truth).toContain(`| Ambermarble ${cut} |`);
    const text = readFileSync(join(root, 'owner-only-pages', 'default', `${slug}.md`), 'utf8');
    for (const claim of gone) expect(text).toContain(`~~Ambermarble ${claim}~~`);
    expect([text.includes(cut), text.includes('Intro\n'), text.trimEnd().endsWith('End')]).toEqual([false, true, true]);
    mkdirSync(home);
    const gbrain = async (...args: string[]): Promise<string> => { const run = await runCli(args, { home, cwd: home, timeoutMs: 110_000 }); expect(run.exitCode, run.stderr).toBe(0); return run.stdout; };
    await gbrain('init', '--pglite', '--no-embedding');
    for (const folder of ['pages', 'owner-only-pages']) expect(JSON.parse(await gbrain('import', join(root, folder, 'default'), '--source', 'default', '--no-embed', '--json'))).toMatchObject({ skipped: 0, errors: 0 });
    const recalled = await gbrain('recall', '--grep', 'Ambermarble', '--json');
    for (const claim of [...gone, cut]) expect(recalled).not.toContain(`Ambermarble ${claim}"`);
    for (const claim of [...stays, 'b', 'c']) expect(recalled).toContain(`Ambermarble ${claim}"`);
  }, 120_000);

  test('a fact or take made from something no longer current is not active', () => {
    const status = (made: Row[]): unknown => exported(`stale-${stale++}`, [OPEN, ...pageRows(1, 'default', 'clean'), ...pageRows(2, 'default', 'gone', { deleted_at_us: 5 }), ...pageRows(3, 'default', 'aside', { frontmatter: { quarantine: {} } }), fact(1, 'made', { entity_slug: null, source_markdown_slug: 'clean' }), ...made]).lines('facts').find(l => l.record.id === 1)!.status;
    let stale = 0;
    const inner = (more: object = {}): Row => fact(2, 'inner', { entity_slug: null, source_markdown_slug: 'clean', ...more });
    expect(status([madeFrom('facts/1', 'facts/2'), inner()])).toBe('active');
    expect(status([madeFrom('facts/1', 'facts/2'), inner({ expired_at_us: 1 })])).toBe('unconfirmed');
    expect(status([madeFrom('facts/1', 'facts/2'), inner(), withdrawal('inner', '*')])).toBe('unconfirmed');
    expect(status([madeFrom('facts/1', 'facts/2'), inner(), ['h\x0Cfacts\x002', '{}']])).toBe('unconfirmed');
    expect(status([madeFrom('facts/1', 'facts/2'), inner({ source_markdown_slug: 'gone' })])).toBe('unconfirmed');
    expect(status([madeFrom('facts/1', 'pages/1'), madeFrom('pages/1', 'pages/3')])).toBe('unconfirmed');
    expect(status([madeFrom('facts/1', 'pages/1'), madeFrom('pages/1', 'facts/2'), inner(), ['h\x0Cfacts\x002', '{}']])).toBe('unconfirmed');
    expect(status([madeFrom('facts/1', 'takes/2'), take(2, 1, { active: false })])).toBe('unconfirmed');
    expect(status([madeFrom('facts/1', 'pages/02')])).toBe('withdrawn_or_expired');
  });

  test('the cases earlier versions of this script got wrong', () => {
    const boxed = [OPEN, source('box', { owner_only: true }), ...pageRows(1, 'default', 'open'), ...pageRows(2, 'box', 'boxed')];
    // A numeric id with leading zeroes, an id that names no page, and a page named through an id that does not resolve but has a lineage of its own.
    const lineage = exported('case-lineage', [...boxed, ...pageRows(3, 'default', 'made'), fact(1, 'a', { entity_slug: null, source_markdown_slug: 'open' }), madeFrom('facts/1', 'pages/000000000000000002'), fact(2, 'b', { entity_slug: null, source_markdown_slug: 'open' }), madeFrom('facts/2', 'pages/default:missing'),
      madeFrom('pages/3', 'pages/default:prior'), madeFrom('pages/default:prior', 'pages/2')]);
    expect(lineage.lines('facts').map(l => [l.owner_only, l.status])).toEqual([[true, 'active'], ['unknown', 'unconfirmed']]);
    // The first fact is also on `open`, so that page is held back too.
    expect([existsSync(join(lineage.root, 'pages')), filesOf(join(lineage.root, 'owner-only-pages'))]).toEqual([false, ['box/boxed.md', 'default/made.md', 'default/open.md']]);
    // An open loop whose person is in another source, and a guest's note kept as a page that is private or gone.
    const others = exported('case-others', [...boxed, row([0x46, 0x08], 1, { counterparty_slug: 'boxed', counterparty_source_id: 'box' }), row([0x46, 0x08], 2, { counterparty_slug: 'open', counterparty_source_id: 'gone' }), row([0x46, 0x08], 3, { page_slug: 'open' }), [key([0x7E, 0x70], u64be(1), 'box\0boxed'), '{}'], [key([0x7E, 0x70], u64be(1), 'default\0purged'), '{}']]);
    expect([others.lines('open_loops'), others.lines('guest_promotions')].map(lines => lines.map(l => l.owner_only))).toEqual([[true, 'unknown', 'unknown'], ['unknown', 'unknown']]);
    // A source whose id ends in the name of a private one.
    const home = exported('case-home', [source('work', { owner_only: true }), source('homework'), ...pageRows(1, 'homework', 'open')]);
    expect([home.lines('pages')[0]!.owner_only, home.lines('sources').map(l => [l.record.id, l.owner_only]), filesOf(join(home.root, 'pages'))]).toEqual([false, [['homework', 'unknown'], ['work', true]], ['homework/open.md']]);
    // A fact with no entity in a brain with a page named `null`, and one the user said about someone who has no page.
    const names = exported('case-names', [...boxed, ...pageRows(3, 'default', 'null', { deleted_at_us: 5 }), fact(1, 'a', { entity_slug: null, source_markdown_slug: 'open' }), fact(2, 'b', { source: 'user_said', entity_slug: 'people/nobody', source_markdown_slug: null })]);
    expect(names.lines('facts').map(l => [l.owner_only, l.status])).toEqual([['unknown', 'active'], ['unknown', 'unconfirmed']]);
    // Letters whose lower case differs between databases: the withdrawal of one is no proof about the other.
    const letters = exported('case-letters', [...boxed, ...['\u24D0', '\u24B6'].map((text, i) => fact(i + 1, text, { entity_slug: null, source_markdown_slug: 'open' })), withdrawal('\u24D0', '*')]);
    expect(letters.lines('facts').map(l => l.status)).toEqual(['withdrawn_or_expired', 'unconfirmed']);
    // A name without a folder is that of `people/<name>` too; a take in another source than its page; and rows replaced by another one.
    const rest = exported('case-rest', [...boxed, ...pageRows(3, 'default', 'alice'), ...pageRows(4, 'default', 'people/alice', { frontmatter: { visibility: 'private' } }), fact(1, 'a', { entity_slug: 'alice', source_markdown_slug: 'open' }), fact(2, 'b', { entity_slug: null, source_markdown_slug: 'open', superseded_by: 1 }), fact(3, 'c', { entity_slug: null, source_markdown_slug: 'open', consolidated_into: 91 }),
      take(1, 1, { source_id: 'box' }), take(2, 1, { superseded_by: 3 }), entry(1, 1, { source_id: 'box' })]);
    expect([rest.lines('facts').map(l => [l.owner_only, l.status]), rest.lines('takes').map(l => [l.owner_only, l.status]), rest.lines('timeline_entries').map(l => l.owner_only)]).toEqual([[[true, 'active'], ['unknown', 'withdrawn_or_expired'], ['unknown', 'unconfirmed']], [[true, 'active'], ['unknown', 'inactive']], [true]]);
    // Facts of a member's or a shared memory page that is deleted, set aside or gone, and a take whose holder has no page.
    const memory = exported('case-memory', [...boxed, ...pageRows(3, 'default', 'memory/members/a', { deleted_at_us: 5 }), ...pageRows(4, 'default', 'memory/scope', { frontmatter: { quarantine: {} } }), ...['memory/members/a', 'memory/scope', 'memory/members/none'].map((holder, i) => fact(i + 1, 'a', { entity_slug: null, source_markdown_slug: holder })), take(1, 1, { holder: 'people/gone' })]);
    expect([memory.lines('facts').map(l => [l.owner_only, l.status]), memory.lines('takes').map(l => l.status)]).toEqual([[[true, 'withdrawn_or_expired'], ['unknown', 'unconfirmed'], [true, 'unconfirmed']], ['unconfirmed']]);
    // A page whose own name ends in `.md`, which is not the page named without it.
    const dotted = exported('case-dotted', [...boxed, ...pageRows(3, 'default', 'notes/x'), ...pageRows(4, 'default', 'notes/x.md', { deleted_at_us: 5, frontmatter: { visibility: 'private' } }), fact(1, 'a', { source: 'sync:import', context: 'notes/x.md — said', entity_slug: null, source_markdown_slug: null })]);
    expect(dotted.lines('facts').map(l => [l.owner_only, l.status])).toEqual([[true, 'withdrawn_or_expired']]);
  });

  test('a brain with a global mark is exported as owner-only throughout', () => {
    const { root, summary, lines } = exported('global-mark', [['Mowner_only_mark/global/x', '1'], ['Sdefault', '{"id":"default","config":{}}'], ['Csearch.mode', 'x'], ...pageRows(1, 'default', 'open'), fact(1, 'a fact')]);
    expect([summary.owner_only_unknown, summary.pages.owner_only, filesOf(join(root, 'owner-only-pages')), ['facts', 'sources', 'config'].map(type => lines(type)[0]!.owner_only)]).toEqual([true, 1, ['default/open.md'], [true, true, true]]);
  });

  test('stored segments that were changed, or do not add up, are not exported as a page', () => {
    const text = Buffer.from('body'), sha = sha256(text), id = u64be(1);
    const rows = (body: string, bytes: number): Array<[string | Buffer, string]> => [OPEN, ...pageRows(1, 'default', 'a'), [Buffer.concat([Buffer.from([0x62, 5]), id]), JSON.stringify({ body_storage: 'segmented', body_generation: 1, body_bytes: bytes })],
      [Buffer.concat([Buffer.from([0x62, 2]), id]), JSON.stringify({ pageId: 1, genFrom: 1, genTo: null, seq: 0, region: 'truth', sourceId: 'default', sha256: sha, stagingId: null })], [Buffer.concat([Buffer.from([0x62, 1]), Buffer.from('default\0'), Buffer.from(sha, 'hex')]), JSON.stringify({ body })]];
    expect(exported('segments-whole', rows(text.toString('hex'), 4)).summary).toMatchObject({ complete: true, pages: { live: 1 } });
    expect(exported('segments-changed', rows(Buffer.from('b0dy').toString('hex'), 4)).summary.unreadable.map(u => u.reason)).toEqual(['a: segment 0 of the page body is missing or damaged']);
    expect(exported('segments-short', rows(text.toString('hex'), 5)).summary.unreadable.map(u => u.reason)).toEqual(['a: the page body is incomplete']);
    expect(exported('segments-empty', [OPEN, ...pageRows(1, 'default', 'a'), [Buffer.concat([Buffer.from([0x62, 5]), id]), '{"body_storage":"segmented","body_generation":2,"body_bytes":0}']]).summary).toMatchObject({ complete: true, pages: { live: 1 } });
  });

  test('a store that holds another number of records than it says is refused', () => {
    const table = memoryTable([['Sa', '{"id":"a"}']]), root = join(work, 'count');
    mkdirSync(root);
    expect(() => exportRecords({ ...table, length: 2 }, root, newSummary(NATIVE.FORMAT as never))).toThrow(expect.objectContaining({ code: 'count_mismatch' }));
  });

  test('login secrets are blanked and the rest of the record stays', () => {
    const root = join(work, 'secrets'), summary = newSummary(NATIVE.FORMAT as never);
    mkdirSync(root);
    exportRecords(memoryTable([[Buffer.from('m\x2Bt1'), '{"id":"t1","name":"laptop","token_hash":"SECRET\\"1","scopes":["read"]}'], [Buffer.from('m\x2CSECRET2'), '{"token_hash":"SECRET2","client_id":"c1","token_type":"access"}'], ['Ww1', '{"id":"w1","lane":"cli","credential_hash":"SECRET3"}']]), root, summary);
    const text = filesOf(join(root, 'records')).map(f => readFileSync(join(root, 'records', f), 'utf8')).join('');
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain(Buffer.from('SECRET').toString('hex'));
    expect(JSON.parse(text.split('\n').find(l => l.includes('laptop'))!).record).toEqual({ id: 't1', name: 'laptop', token_hash: '[omitted login secret]', scopes: ['read'] });
    expect([summary.complete, summary.secrets_omitted]).toEqual([true, { access_tokens: 1, oauth_tokens: 1, local_writers: 1 }]);
  });

  test('a damaged record file is refused and nothing is left behind', async () => {
    const from = unpack(NATIVE, 'damaged', data => { data[data.lastIndexOf('Alice prefers coffee')]! ^= 1; });
    expect(await failure(() => recoverRustBrain(from, `${from}-out`))).toBe('corrupt');
    nothingLeft(`${from}-out`);
  });

  test('when the newest save is damaged, the one before it is exported and the export is not complete', async () => {
    const from = unpack(NATIVE, 'half-written', data => { data[64 + 128 * (data[9]! & 1) + 8]! ^= 1; data[9]! &= ~4; });
    const summary = await recoverRustBrain(from, `${from}-out`);
    expect([summary.complete, summary.unreadable.map(u => u.kind)]).toEqual([false, ['newest save']]);
    expect(summary.pages.live).toBeGreaterThan(0);
  });

  test('a file that was not closed is read at its newest whole save, wherever the header points', async () => {
    const path = join(work, 'slots.redb'), read = (change: (data: Buffer) => void) => {
      const data = bytesOf(NATIVE); change(data); writeFileSync(path, data);
      const table = openRedbTable(path, 'kv'); table.close(); return [table.length, table.newestCommitError];
    };
    const flip = (data: Buffer): void => { data[9]! ^= 1; }, notClosed = (data: Buffer): void => { data[9]! = (data[9]! | 2) & ~4; };
    const newest = read(() => {}), torn = (data: Buffer): void => { data[64 + 128 * (1 - (data[9]! & 1)) + 105]! ^= 0xFF; };
    expect(read(data => { notClosed(data); flip(data); })).toEqual(newest);
    expect(read(data => { notClosed(data); torn(data); })).toEqual(newest);
    const misnumbered = (data: Buffer): void => { const slot = 64 + 128 * (data[9]! & 1); data.fill(0, slot + 104, slot + 112); };
    expect(read(data => { notClosed(data); misnumbered(data); })[1]).toContain('checksum');
    const damaged = (data: Buffer): void => { data[64 + 128 * (data[9]! & 1) + 8]! ^= 1; };
    expect(() => read(data => { data[9]! |= 4; damaged(data); })).toThrow('checksum');
  });

  test('a second run for the same output folder stops and leaves the first run alone', async () => {
    const from = unpack(NATIVE, 'twice'), out = `${from}-out`, codes = await Promise.all([failure(() => recoverRustBrain(from, out)), failure(() => recoverRustBrain(from, out))]);
    expect(codes.sort()).toEqual(['output_exists', undefined] as never);
    expect(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).complete).toBe(true);
  });

  test.skipIf(process.platform === 'win32')('an output folder reached through a symbolic link works', async () => {
    const from = unpack(NATIVE, 'linked'), real = join(work, 'real');
    mkdirSync(real);
    symlinkSync(real, join(work, 'link'));
    expect((await recoverRustBrain(from, join(work, 'link', 'out'))).complete).toBe(true);
    expect(existsSync(join(real, 'out', 'manifest.json'))).toBe(true);
  });

  test('a brain that changes while it is copied is refused, and nothing is left behind', async () => {
    const from = unpack(NATIVE, 'in-use'), out = join(work, 'in-use-out'), records = join(from, 'records.redb');
    const { copyFileSync } = fs, copying = spyOn(fs, 'copyFileSync').mockImplementation((a, b, mode) => { copyFileSync(a, b, mode); writeFileSync(records, 'x', { flag: 'a' }); });
    try { expect(await failure(() => recoverRustBrain(from, out))).toBe('store_in_use'); } finally { copying.mockRestore(); }
    nothingLeft(out);
  });

  test('a FORMAT file that cannot be read is refused', async () => {
    const from = unpack(NATIVE, 'bad-format');
    writeFileSync(join(from, 'FORMAT'), 'x');
    expect(await failure(() => recoverRustBrain(from, `${from}-out`))).toBe('bad_format_file');
    nothingLeft(`${from}-out`);
  });

  test('a format no release wrote, a folder that is no brain, a current backup and an existing output are refused', async () => {
    const newer = unpack({ ...NATIVE, FORMAT: { ...NATIVE.FORMAT!, format_version: 29 } }, 'newer'), out = join(work, 'refused-out');
    expect(await failure(() => recoverRustBrain(newer, out))).toBe('unknown_format');
    expect(await failure(() => recoverRustBrain(FIXTURES, out))).toBe('not_a_store');
    expect(await failure(() => recoverRustBrain(join(work, 'missing'), out))).toBe('not_a_store');
    const manifest = Buffer.from('{"kind":"gbrain-pglite","format_version":1,"entries":[]}'), length = Buffer.alloc(4);
    length.writeUInt32BE(manifest.length);
    writeFileSync(join(work, 'pglite.backup'), Buffer.concat([Buffer.from('GBRAIN-BACKUP-1\n'), length, manifest]));
    expect(['not_a_rust_backup', 'invalid_backup']).toContain(await failure(() => recoverRustBrain(join(work, 'pglite.backup'), out)) ?? '');
    nothingLeft(out);
    mkdirSync(out);
    expect(await failure(() => recoverRustBrain(unpack(NATIVE, 'exists'), out))).toBe('output_exists');
    expect(readdirSync(out)).toEqual([]);
  });

  test('the command says in its exit code whether the export is complete', () => {
    const run = (...args: string[]) => { const p = Bun.spawnSync(['bun', join(import.meta.dir, '..', 'scripts', 'recover-rust-brain.ts'), ...args]); return { code: p.exitCode, err: p.stderr.toString() }; };
    const good = unpack(NATIVE, 'cli-good'), older = unpack(NATIVE, 'cli-older', data => { data[64 + 128 * (data[9]! & 1) + 8]! ^= 1; data[9]! &= ~4; });
    expect(run()).toMatchObject({ code: 2 });
    expect(run(good, '--to', `${good}-out`)).toEqual({ code: 0, err: '' });
    expect(run(good, '--to', `${good}-out`)).toMatchObject({ code: 1, err: expect.stringContaining('The old brain was not changed.') });
    expect(run(older, '--to', `${older}-out`)).toMatchObject({ code: 4, err: expect.stringContaining('keep the old brain') });
  });
});

test('xxh3 matches the reference implementation at every length class', () => {
  const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => Number((BigInt(i) * 2654435761n >> 13n) & 255n)));
  // Written with python-xxhash's xxh3_128_hexdigest.
  const expected: Record<number, string> = {
    9: '0d39db6431d37a74895c8a562da51412', 16: '29be75b0bbbb5284aafffcec5df2cb27', 17: 'db7e8f77961e47fd878751509ecfdb8b', 33: '3411cfe692c2e51ee2928442749dbe83', 65: 'b6dfa5aac5c63dc2f5b4ade8de9a76a3',
    112: '5d4989739baf67c799bee26ccfbf3e76', 128: 'ba44fd018231af4cbbe087d879edcc78', 129: '522c922743fd67f1b8075934107218e5', 240: '4f49ccc8526aa7ad407883ea5ef95b9a', 241: '50b62ee1ee6455a7bc424a2c480dd281',
    1024: '53bd178b75ab292e1fd15e7d36f5e1bc', 1025: 'd1ad5f4a3cce4374fe08e5a874d23fd2', 5000: '971956c2a9ecb28a853377ef13cec7bd',
  };
  for (const [length, hash] of Object.entries(expected)) expect(xxh3(data.subarray(0, Number(length))).toString(16).padStart(32, '0')).toBe(hash);
});
