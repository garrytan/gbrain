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
import { writeBackupArchive } from '../src/core/backup/archive.ts';
import { claimHashes, exportRecords, newSummary, recoverRustBrain, storedFormat, type RecoverSummary } from '../scripts/recover-rust-brain.ts';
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
  /** v0.60.773.0 could not write a page stored in segments. */
  const segmented = brain.release !== 'v0.60.773.0';
  /** The live pages of an older state are not where the guide's import commands look: a page removed later is among them. */
  const live = brain.kind === 'backup' || brain.kind === 'shadow' ? 'pages-to-check' : 'pages', folderOf = (page: { folder: string }): string => page.folder === 'pages' ? live : page.folder;
  beforeAll(async () => {
    from = unpack(brain, brain.file.replace('.gz', ''));
    out = `${from}-out`;
    summary = await recoverRustBrain(from, out);
  });
  const one = (type: string, match: (line: Line) => boolean): Line => { const found = recordsOf(out, type).filter(match); expect(found).toHaveLength(1); return found[0]!; };

  test('reads every record and leaves the original as it was', () => {
    expect({ complete: summary.complete, unreadable: summary.unreadable, shadow: summary.shadow_copy })
      .toEqual({ complete: true, unreadable: [], shadow: brain.kind === 'shadow' });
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

  test('each page is Markdown, marked private, and no record is called public or still current', () => {
    for (const page of PAGES) {
      const parsed = parseMarkdown(readFileSync(join(out, folderOf(page), page.source, `${page.slug}.md`), 'utf8'), `${page.slug}.md`);
      expect({ type: parsed.type, title: parsed.title, compiled_truth: parsed.compiled_truth, timeline: parsed.timeline, frontmatter: parsed.frontmatter, tags: parsed.tags })
        .toEqual({ type: page.type, title: page.title, compiled_truth: page.compiled_truth, timeline: page.timeline, frontmatter: { ...page.frontmatter, visibility: 'private' }, tags: page.slug === 'notes/beta' && page.source === 'default' ? ['kept-tag'] : [] });
      const { status, record } = one('pages', l => l.record.slug === page.slug && l.record.source_id === page.source);
      expect([status, record.frontmatter]).toEqual([page.folder === 'deleted-pages' ? 'deleted' : 'live', page.frontmatter]);
    }
    const extra = brain.kind === 'shadow' ? ['doomed', 'seeded'].map(slug => `${live}/default/notes/${slug}.md`) : [];
    expect(filesOf(out).filter(f => f.endsWith('.md'))).toEqual([...PAGES.map(p => `${folderOf(p)}/${p.source}/${p.slug}.md`), ...extra, ...(segmented ? [`${live}/default/${SEGMENTED.slug}.md`] : [])].sort());
    for (const type of filesOf(join(out, 'records'))) for (const line of recordsOf(out, type.replace('.jsonl', ''))) expect([line.kind, 'owner_only' in line, line.status === 'active']).toEqual([line.kind, false, false]);
  });

  test.if(segmented)('a page stored in segments is put back together from its newest version', () => {
    const parsed = parseMarkdown(readFileSync(join(out, live, 'default', `${SEGMENTED.slug}.md`), 'utf8'), 'x.md');
    expect([parsed.title, parsed.compiled_truth, parsed.timeline]).toEqual([SEGMENTED.title, SEGMENTED.truth.join('').trimEnd(), SEGMENTED.timeline.trimEnd()]);
  });

  test('every other record a user can have written keeps its fields, links and labels', () => {
    const alice = 'people/alice-example';
    expect(one('links', l => l.record.link_type === 'mentions')).toMatchObject({ from_slug: 'notes/beta', to_slug: alice, record: { context: LINK_CONTEXT, link_source: 'manual' } });
    expect(one('links', l => l.record.link_type === 'synthesized_from')).toMatchObject({ from_slug: 'concepts/derived', to_slug: 'notes/secret' });
    expect(one('timeline_entries', () => true)).toMatchObject({ page_slug: alice, record: TIMELINE });
    expect(one('raw_data', () => true)).toMatchObject({ page_slug: alice, record: { source: 'crm', data: RAW_DATA } });
    expect(one('ingest_log', () => true).record).toMatchObject(INGEST);
    expect(one('config', l => l.key_parts?.[0] === 'notes.custom').record).toBe(TEXT);
    expect(one('page_aliases', l => l.key_parts?.[1] === 'ally')).toMatchObject({ key_parts: ['default', 'ally', alice, 'frontmatter'], record: null });
    expect(one('page_versions', l => l.record.compiled_truth === 'Beta text')).toMatchObject({ page_slug: 'notes/beta' });
    expect(one('facts', l => l.record.fact === 'Alice prefers coffee')).toMatchObject({ status: 'unknown', record: { visibility: 'private', entity_slug: alice, context: TEXT } });
    expect(one('facts', l => l.record.fact === 'Alice lives in Oslo')).toMatchObject({ status: 'withdrawn_or_expired', record: { visibility: 'world' } });
    expect(one('facts', l => l.record.fact === 'Owner-only fact')).toMatchObject({ record: { source_id: 'secretbox' } });
    expect(one('takes', () => true)).toMatchObject({ status: 'unknown', page_slug: alice, record: TAKE });
    const { page_slug: _, ...file } = FILE;
    expect(one('files', () => true)).toMatchObject({ page_slug: alice, record: file });
    expect(one('open_loops', l => l.record.status === 'open').record).toMatchObject({ summary: LOOP.summary, evidence: LOOP.evidence, counterparty_email: LOOP.counterpartyEmail });
    expect(one('open_loops', l => l.record.status === 'done').record).toMatchObject({ summary: 'Closed loop', closed_by: 'owner note here' });
    expect(one('loop_suppressions', () => true).key_parts).toEqual(['default', 'sender', 'muted@example.com']);
    expect(one('minion_jobs', () => true).record).toMatchObject({ name: JOB.name, queue: JOB.queue, data: JOB.data });
    expect(recordsOf(out, 'sources').map(l => [l.record.id, l.record.name])).toEqual(expect.arrayContaining([['second', 'Second'], ['secretbox', 'Box']]));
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
  // The last one is a copy of another page.
  odd.push(['memory/members/m1', true, {}], ['held/quarantine', true, { frontmatter: { quarantine: {} } }], ['held/private', true, { frontmatter: { visibility: 'private' } }], ['held/frontmatter-slug', true, { frontmatter: { slug: 'other/place' } }], ['held/open-fence', true, { compiled_truth: 'x\n<!--- gbrain:facts:begin -->\n| broken' }], ['held/visibility', true, { frontmatter: { visibility: 'Private' } }], ['held/a b', false, { frontmatter: { visibility: 'private' } }], ['odd/id-4', false, { title: 'T', compiled_truth: 'same', frontmatter: { id: 'one', quarantine: {} } }]);
  const pages: Array<[string, object]> = [...[...importable, ...refused].map((slug): [string, object] => [slug, {}]), ...odd.map(([slug, , more]): [string, object] => [slug, more])];
  exportRecords(memoryTable([OPEN, ...pages.map(([slug, more], i) => [`Pdefault\0${slug}`, JSON.stringify({ id: i + 1, source_id: 'default', slug, type: 'note', title: slug, frontmatter: {}, compiled_truth: `body of ${slug}`, timeline: '', tags: [], ...more })] as [string, string])]), out, summary);
  expect(summary.pages).toEqual({ live: pages.length, deleted: 0, hidden: 0 });
  const gbrain = async (...args: string[]): Promise<string> => { const run = await runCli(args, { home, cwd: home, timeoutMs: 110_000 }); expect(run.exitCode, run.stderr).toBe(0); return run.stdout; };
  await gbrain('init', '--pglite', '--no-embedding');
  const report = JSON.parse(await gbrain('import', join(out, 'pages', 'default'), '--source', 'default', '--no-embed', '--json'));
  const inBrain = (JSON.parse(await gbrain('list', '--json', '--limit', '500')) as Array<{ slug: string }>).map(p => p.slug), listed = summary.pages_by_id.map(p => p.slug);
  expect([...inBrain, ...listed].sort()).toEqual(pages.map(([slug]) => slug).sort());
  expect([report.skipped, report.errors, report.imported]).toEqual([0, 0, inBrain.length]);
  expect(listed.sort()).toEqual([...refused, ...odd.filter(([, ok]) => !ok).map(([slug]) => slug)].sort());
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
    expect([summary.complete, filesOf(join(root, 'pages'))]).toEqual([true, ['_by-id/_other/1.md', '_by-id/_other/2.md', '_by-id/_other/3.md']]);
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
  const purge = (text: string, subject: string): [Buffer, string] => [Buffer.concat([Buffer.from([0x46, 0x0F]), Buffer.from(['default', 'world', subject, claimHashes(text)[0], ''].join('\0'))]), '{"purged_at_us":1}'];

  test('a fact says it ended only when the brain itself says so', () => {
    const status = Object.fromEntries(exported('fact-status', [
      OPEN, ...pageRows(1, 'default', 'people/a'), ...pageRows(2, 'default', 'carl'), ...pageRows(3, 'default', 'dora', { deleted_at_us: 5 }),
      fact(1, 'still there'), fact(2, 'expired', { expired_at_us: 1 }), fact(3, 'ended', { valid_until_us: 1 }), fact(4, 'ends later', { valid_until_us: 9e15 }), fact(5, 'replaced', { superseded_by: 1 }),
      fact(6, 'Withdrawn, by name.'), withdrawal('withdrawn by name', 'people/a'), fact(7, 'first hash'), withdrawal('first hash', '*', 1), fact(8, 'other subject'), withdrawal('other subject', 'people/b'),
      fact(9, 'no page', { entity_slug: 'bob' }), withdrawal('no page', 'people/b'), ...['\u24D0', '\u24B6'].map((text, i) => fact(10 + i, text)), withdrawal('\u24D0', '*'),
      // A name with a page of its own, one whose page is deleted, and the two kinds of memory page, which only their own withdrawals reach.
      fact(12, 'live name', { entity_slug: 'carl' }), withdrawal('live name', 'people/b'), fact(13, 'deleted name', { entity_slug: 'dora' }), withdrawal('deleted name', 'people/b'),
      fact(14, 'member, all', { entity_slug: null, source_markdown_slug: 'memory/members/a' }), withdrawal('member, all', '*'), fact(15, 'member, own', { entity_slug: null, source_markdown_slug: 'memory/members/a' }), withdrawal('member, own', 'memory/members/a'),
      fact(16, 'scope, own', { source_markdown_slug: 'memory/scope' }), withdrawal('scope, own', 'memory/scope'), fact(17, 'by a member', { entity_slug: 'bob' }), withdrawal('by a member', 'memory/members/a'), fact(18, 'by the scope', { entity_slug: 'bob' }), withdrawal('by the scope', 'memory/scope'),
      // A purge goes by who the fact is about, never by the memory page it is on.
      fact(19, 'purged'), purge('purged', 'people/a'), fact(20, 'purged for all'), purge('purged for all', '*'), fact(21, 'purged, no page', { entity_slug: 'bob' }), purge('purged, no page', 'people/b'), fact(22, 'purged, on scope', { source_markdown_slug: 'memory/scope' }), purge('purged, on scope', 'memory/scope'),
    ]).lines('facts').map(l => [l.record.id, l.status])), ended = 'withdrawn_or_expired';
    // The eleventh has a letter whose lower case differs between databases, so the withdrawal of its small form is no proof.
    expect(status).toEqual({ 1: 'unknown', 2: ended, 3: ended, 4: 'unknown', 5: ended, 6: ended, 7: ended, 8: 'unknown', 9: ended, 10: ended, 11: 'unknown', 12: 'unknown', 13: ended, 14: 'unknown', 15: ended, 16: ended, 17: 'unknown', 18: 'unknown', 19: ended, 20: ended, 21: ended, 22: 'unknown' });
  });

  type Row = [string | Buffer, string | Buffer];
  const key = (tag: number[], ...rest: Array<string | Buffer>): Buffer => Buffer.concat([Buffer.from(tag), ...rest.map(r => Buffer.from(r as string))]);
  const row = (tag: number[], id: number, record: object): Row => [key(tag, u64be(id)), JSON.stringify({ id, source_id: 'default', ...record })];
  const take = (id: number, page_id: number, more: object = {}): Row => row([0x41, 0x01], id, { page_id, claim: 'c', active: true, ...more });
  test('a take says it was closed only when its record does, and that its page is deleted', () => {
    const { lines } = exported('take-status', [OPEN, ...pageRows(1, 'default', 'notes/a'), ...pageRows(2, 'default', 'notes/gone', { deleted_at_us: 5 }), take(1, 1), take(2, 1, { active: false }), take(3, 1, { superseded_by: 1 }), take(4, 2)]);
    expect(lines('takes').map(l => [l.status, l.page_slug, l.page_deleted])).toEqual([['unknown', 'notes/a', undefined], ['inactive', 'notes/a', undefined], ['inactive', 'notes/a', undefined], ['unknown', 'notes/gone', true]]);
  });

  test('what the old brain no longer showed is not among the pages to import, and says why', () => {
    const held = (table: string, id: number): Row => [key([0x68, 0x0C], `${table}\0${id}`), '{"source_id":"default","request_id":null,"reason":"purge","marked_at_us":1}'];
    const { root, summary, lines } = exported('hidden', [OPEN, ['Sold', '{"id":"old","config":{},"archived":true,"archived_at_us":1}'], ['Swork', '{"id":"work","config":{},"archived":false}'],
      ...pageRows(1, 'default', 'a'), ...pageRows(2, 'default', 'b'), ...pageRows(3, 'old', 'a'), ...pageRows(4, 'old', 'c:d'), ...pageRows(5, 'old', 'gone', { deleted_at_us: 5 }), ...pageRows(6, 'work', 'a'), held('pages', 2), held('facts', 1), held('takes', 6), fact(1, 'one'), fact(6, 'six'), take(1, 1), take(6, 1)]);
    const purged = 'held after a purge of something it was made from', archived = 'its source was archived';
    expect(filesOf(root).filter(f => f.endsWith('.md'))).toEqual(['deleted-pages/old/gone.md', 'hidden-pages/_by-id/old/4.md', 'hidden-pages/default/b.md', 'hidden-pages/old/a.md', 'pages/default/a.md', 'pages/work/a.md']);
    expect([summary.pages, summary.hidden_pages.map(p => [p.id, p.source_id, p.slug, p.reason])]).toEqual([{ live: 2, deleted: 1, hidden: 3 }, [[2, 'default', 'b', purged], [3, 'old', 'a', archived], [4, 'old', 'c:d', archived]]]);
    expect(lines('pages').map(l => [l.record.id, l.status, l.status_reason])).toEqual([[1, 'live', undefined], [2, 'hidden', purged], [3, 'hidden', archived], [4, 'hidden', archived], [5, 'deleted', undefined], [6, 'live', undefined]]);
    expect([...lines('facts'), ...lines('takes')].map(l => [l.record.id, l.status])).toEqual([[1, 'withdrawn_or_expired'], [6, 'unknown'], [1, 'unknown'], [6, 'inactive']]);
  });

  test('the Markdown of a page is private whatever the page said, and the JSON has what it said', () => {
    const own = [{ visibility: 'world' }, { visibility: 'Private' }, { Visibility: 'world' }, { readable_by: ['member:a'] }, {}, null], { root, lines } = exported('marked-private', [OPEN, ...own.flatMap((frontmatter, i) => pageRows(i + 1, 'default', `notes/p${i}`, { frontmatter })), ...pageRows(9, 'default', 'c:d'), ...pageRows(10, 'default', 'notes/gone', { deleted_at_us: 5 })]);
    const files = filesOf(root).filter(f => f.endsWith('.md'));
    expect(files).toHaveLength(own.length + 2);
    for (const file of files) expect([file, readFileSync(join(root, file), 'utf8').split('\n---\n')[0]!.split('\n').filter(line => line === 'visibility: private')]).toEqual([file, ['visibility: private']]);
    expect(readFileSync(join(root, 'pages', 'default', 'notes', 'p3.md'), 'utf8')).toContain('readable_by:\n  - member:a\n');
    expect(lines('pages').filter(l => l.record.id < 9).map(l => l.record.frontmatter)).toEqual(own);
  });

  test('a proposed link change and a page label guard are read, and name their pages', () => {
    const { summary, lines } = exported('edge-proposals', [...pageRows(1, 'default', 'a'), ...pageRows(2, 'default', 'b', { deleted_at_us: 5 }), [Buffer.concat([Buffer.from([0x51, 0x04]), u64be(1)]), '{"id":1,"source_id":"default","from_page_id":1,"a_to_page_id":2,"b_to_page_id":1,"link_type":"works_at"}'],
      [Buffer.concat([Buffer.from([0x51, 0x05]), u64be(1), u64be(2), u64be(1), Buffer.from('works_at\0hash')]), '1'], [Buffer.concat([Buffer.from([0x74, 0x0E]), u64be(1)]), '{"tier":"trusted","set_at_us":1}']]);
    expect([summary.complete, summary.exported.link_edge_proposals, summary.index_entries]).toEqual([true, 1, 3]);
    expect(lines('link_edge_proposals')[0]).toMatchObject({ from_slug: 'a', a_to_slug: 'b', a_to_deleted: true, b_to_slug: 'a' });
    expect(lines('page_label_guards')[0]).toMatchObject({ page_slug: 'a' });
  });

  test('the last value of the frontmatter keeps the blank space at its end', () => {
    const memo = 'Memo body\nexample   \n\n', { root } = exported('frontmatter-end', [OPEN, ...pageRows(1, 'default', 'a', { frontmatter: { visibility: 'private', memo } }), ...pageRows(2, 'default', 'c:d', { frontmatter: { visibility: 'world', memo } })]);
    for (const file of ['default/a.md', '_by-id/default/2.md']) expect(parseMarkdown(readFileSync(join(root, 'pages', file), 'utf8'), 'a.md').frontmatter).toMatchObject({ visibility: 'private', memo });
  });

  test('a source that has only pages gbrain import cannot take has its folder, so that it can be registered', () => {
    const { root } = exported('by-id-only', [OPEN, ['Swork', '{"id":"work","config":{}}'], ...pageRows(1, 'work', 'notes/q3:plan')]);
    expect(readdirSync(join(root, 'pages')).sort()).toEqual(['_by-id', 'work']);
    expect(readdirSync(join(root, 'pages', 'work'))).toEqual([]);
  });

  test('a number in the frontmatter that would be rounded keeps every digit in the Markdown', () => {
    const [[key, value], index] = pageRows(1, 'default', 'a', { frontmatter: { acct: 'N', list: [1, 2.5, 1e3], rate: 0.1, year: 2026, max: 9007199254740991, half: 'H', tiny: 'T', large: 1e21, huge: 'G' } }) as [[string, string], [string, string]];
    const { root, lines } = exported('exact-numbers', [OPEN, [key, value.replace('"N"', '9007199254740993').replace('"H"', '0.50').replace('"G"', '1e400').replace('"T"', `0.${'0'.repeat(325)}1`)], index]);
    expect(parseMarkdown(readFileSync(join(root, 'pages', 'default', 'a.md'), 'utf8'), 'a.md').frontmatter).toEqual({ acct: '9007199254740993', list: [1, 2.5, 1000], rate: 0.1, year: 2026, max: 9007199254740991, half: 0.5, tiny: `0.${'0'.repeat(325)}1`, large: 1e21, huge: '1e400', visibility: 'private' });
    expect(lines('pages')).toHaveLength(1);
  });

  test('a page whose text an import would divide otherwise is listed', () => {
    const { summary } = exported('timeline-line', [OPEN, ...pageRows(1, 'default', 'a', { compiled_truth: 'First\n<!-- timeline -->\nSecond', timeline: 'Real' }), ...pageRows(2, 'default', 'b', { compiled_truth: '\nFirst\n\n---\n\nSecond\n', timeline: 'Real' }), ...pageRows(3, 'default', 'c', { compiled_truth: 'First\n\n## Timeline\n- 2026-01-01 | met' })]);
    expect(summary.text_read_as_timeline).toEqual([{ id: 1, source_id: 'default', slug: 'a' }]);
  });

  test('no fact or take of a page comes back with it, and its text is kept as it was stored', async () => {
    const home = join(work, 'tables-home'), marker = (type: string, end: string): string => `<!--- gbrain:${type}:${end} -->`;
    const facts = (...rows: string[]): string => `${marker('facts', 'begin')}\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|${'---|'.repeat(10)}\n${rows.map((row, i) => `| ${i + 1} | ${row}\n`).join('')}${marker('facts', 'end')}`;
    const row = (claim: string, context = ''): string => `Ambermarble ${claim} | fact | 1.0 | world | medium |  |  |  | ${context} |`;
    const takes = `${marker('takes', 'begin')}\n| # | claim | kind | who | weight | since | source |\n|${'---|'.repeat(7)}\n| 1 | Ambermarble take | take | brain | 0.6 | 2026-01 | x |\n${marker('takes', 'end')}`;
    const pages: Record<string, { compiled_truth: string; timeline?: string }> = {
      'people/a': { compiled_truth: `Intro a\n\n## Facts\n\n${facts(row('one'), row('two'))}\n\nMiddle a\n\n## Takes\n\n${takes}\n\nEnd a\n\n| Plain | table |\n|---|---|\n| stays | here |` },
      // An end line quoted in a cell, which one reader of the table takes for the end and another does not.
      'people/b': { compiled_truth: `Intro b\n\n${facts(row('three', `\`${marker('facts', 'end')}\``), row('four'))}\n\nEnd b` },
      'people/c': { compiled_truth: 'Intro c', timeline: `- 2026-01-01 | met\n\n${facts(row('five'))}` },
      'people/d': { compiled_truth: `Intro d\n\n${facts(row('six')).replace(marker('facts', 'end'), '')}` },
      // Takes between lines an author wrote from memory, which an import repairs, and a facts line that appears when the takes are cut out of it.
      'people/f': { compiled_truth: `Intro f\n\n${takes.replaceAll('<!---', '<!--')}\n\nEnd f` },
      'people/g': { compiled_truth: `Intro g\n\n${facts(row('seven')).replace(':begin', `:be${marker('takes', 'begin')}${marker('takes', 'end')}gin`)}\n\nEnd g` },
      'people/h': { compiled_truth: `Intro h\n\n${takes.replaceAll('<!---', '<!--').split('\n').slice(0, -1).join('\n')}\n\nAfter a table with no end line` },
      // An end line inside a row, in a table that has a row after it, in one that never ends, and in one that runs on into the timeline.
      'people/i': { compiled_truth: `Intro i\n\n${facts(row('eight', marker('facts', 'end')), row('nine')).replace('| 2 |', '\u00a0| 2 |')}\n\nEnd i` },
      'people/j': { compiled_truth: `Intro j\n\n${facts(row('ten', marker('facts', 'end')), row('eleven')).split('\n').slice(0, -1).join('\n')}` },
      'people/k': { compiled_truth: `Intro k\n\n${marker('facts', 'begin')}`, timeline: `${facts(row('twelve')).split('\n').slice(1).join('\n')}\n\n- 2026-01-02 | called` },
      'people/l': { compiled_truth: `Intro l\n\n${marker('facts', 'begin')}`, timeline: `${facts(row('thirteen')).split('\n').slice(1, -1).join('\n')}\n\n- 2026-01-03 | wrote` },
      // Two tables whose lines cross.
      'people/m': { compiled_truth: `Intro m\n\n${marker('takes', 'begin')}\n${facts(row('fourteen')).replace(marker('facts', 'end'), marker('takes', 'end'))}\n${row('fifteen')}\n${marker('facts', 'end')}\n\nEnd m` },
      'people/n': { compiled_truth: `Intro n\n\n${marker('facts', 'begin')}\n| 1 | ${row('sixteen')}\n${marker('takes', 'end')}\n| 2 | ${row('seventeen')}\n${marker('takes', 'begin')}\n${marker('facts', 'end')}\n\nEnd n` },
      'people/o': { compiled_truth: `| 1 | ${row('eighteen')}\n${marker('facts', 'end')}\n| 2 | ${row('nineteen')}\n${marker('facts', 'end')}\n\nEnd o` },
      'people/p': { compiled_truth: `Intro p\n\n${marker('facts', 'begin')}`, timeline: `| 1 | ${row('twenty')}\n${facts(row('twenty-one'))}\n\n- 2026-01-05 | wired` },
      // An end line of the other kind: the table goes on, in the text and in the timeline.
      'people/r': { compiled_truth: `Intro r\n\n${takes.replace(marker('takes', 'end'), marker('facts', 'end'))}\n| 2 | Ambermarble take two | take | brain | 0.6 | 2026-01 | x |`, timeline: `| 3 | Ambermarble take three | take | brain | 0.6 | 2026-01 | x |\n${marker('takes', 'end')}\n\n- 2026-01-06 | sailed` },
      'people/s': { compiled_truth: `Intro s\n\n${marker('takes', 'begin')}`, timeline: `${facts(row('twenty-two'))}\n| 2 | ${row('twenty-three')}` },
      // A second line of dashes under the first row, and none at all.
      'people/t': { compiled_truth: `Intro t\n\n${takes.replace('\n<!--- gbrain:takes:end', `\n|${'---|'.repeat(7)}\n<!--- gbrain:takes:end`)}\n\n${facts(row('twenty-four')).replace(/\n\|(---\|)+/, '')}\n\nEnd t` },
      // An end line of the other kind, and later a whole table of the first kind.
      'people/u': { compiled_truth: `Intro u\n\n${marker('facts', 'begin')}\n${marker('takes', 'end')}\n| 1 | ${row('twenty-five')}\n${facts(row('twenty-six'))}\n\nEnd u` },
      'people/q': { compiled_truth: `Intro q, which has no table`, timeline: '- 2026-01-04 | paid' },
    };
    const { root, summary } = exported('tables', [OPEN, ...Object.entries(pages).flatMap(([slug, page], i) => pageRows(i + 1, 'default', slug, page))]);
    const stored = readFileSync(join(root, 'pages-with-tables.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)), withTables = Object.keys(pages).slice(0, 19);
    expect(summary.tables_left_out.map(page => [page.slug, page.rows])).toEqual([3, 2, 1, 1, 1, 1, 1, 2, 2, 1, 1, 1, 2, 2, 2, 3, 2, 2, 2].map((rows, i) => [withTables[i]!, rows]));
    expect(summary.tables_left_out_total).toEqual({ pages: 19, rows: 32 });
    expect(stored).toEqual(withTables.map((slug, i) => ({ id: i + 1, source_id: 'default', slug, timeline: '', ...pages[slug] })));
    const texts = Object.keys(pages).map(slug => readFileSync(join(root, 'pages', 'default', `${slug}.md`), 'utf8'));
    expect(texts.join('')).not.toMatch(/Ambermarble|gbrain:/);
    expect(texts.map(text => /^> The facts and takes in the tables of this page \((\d) rows\) were not imported .* on the line with "id":(\d+)\. /m.exec(text)?.slice(1))).toEqual([['3', '1'], ['2', '2'], ['1', '3'], ['1', '4'], ['1', '5'], ['1', '6'], ['1', '7'], ['2', '8'], ['2', '9'], ['1', '10'], ['1', '11'], ['1', '12'], ['2', '13'], ['2', '14'], ['2', '15'], ['3', '16'], ['2', '17'], ['2', '18'], ['2', '19'], undefined]);
    for (const kept of ['Intro a', 'Middle a', 'End a', 'Intro b', 'End b', 'Intro c', 'met', 'Intro d', 'Intro f', 'End f', 'Intro g', 'End g', 'Intro h', 'Intro i', 'End i', 'Intro j', 'Intro k', 'called', 'Intro l', 'wrote', 'Intro m', 'End m', 'Intro n', 'End o', 'Intro p', 'wired', 'Intro r', 'sailed', 'Intro s', 'Intro t', 'End t', 'Intro u', 'End u', 'Intro q, which has no table', 'paid', '| stays | here |']) expect(texts.join('')).toContain(kept);
    mkdirSync(home);
    const gbrain = async (...args: string[]): Promise<string> => { const run = await runCli(args, { home, cwd: home, timeoutMs: 110_000 }); expect(run.exitCode, run.stderr).toBe(0); return run.stdout; };
    await gbrain('init', '--pglite', '--no-embedding');
    expect(JSON.parse(await gbrain('import', join(root, 'pages', 'default'), '--source', 'default', '--no-embed', '--json'))).toMatchObject({ imported: 20, skipped: 0, errors: 0 });
    expect((await gbrain('recall', '--grep', 'Ambermarble', '--json')) + (await gbrain('takes', 'list', '--json')) + (await gbrain('search', 'Ambermarble', '--json'))).not.toContain('Ambermarble ');
    expect(await gbrain('get', 'people/a')).toContain('(3 rows) were not imported from the old brain');
    // Nobody but the owner sees the pages until the owner opens them.
    for (const member of ['owner-example', 'member-example']) await gbrain('access', 'member', 'add', member);
    await gbrain('access', 'owner', 'set', 'owner-example');
    const seen = async (member: string): Promise<boolean[]> => [(await gbrain('list', '--json', '--as', member)).includes('people/b'), (await gbrain('search', 'Intro', '--json', '--as', member)).includes('people/b')];
    expect([await seen('owner-example'), await seen('member-example')]).toEqual([[true, true], [false, false]]);
    // The same import does bring back the rows of a table, so what is missing above is missing because the table is.
    writeFileSync(join(root, 'pages', 'default', 'people', 'a.md'), `---\ntitle: A\ntype: person\nvisibility: private\n---\n${pages['people/a']!.compiled_truth}\n`);
    await gbrain('import', join(root, 'pages', 'default'), '--source', 'default', '--no-embed', '--json');
    expect([await gbrain('recall', '--grep', 'Ambermarble', '--json'), await gbrain('takes', 'list', '--json')].map(said => said.includes('Ambermarble '))).toEqual([true, true]);
  }, 120_000);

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
    // The last save may have removed a page that this one still has.
    expect([summary.check_first, existsSync(join(`${from}-out`, 'pages')), existsSync(join(`${from}-out`, 'pages-to-check', 'default', 'notes', 'beta.md'))]).toEqual([[expect.stringContaining('one save earlier')], false, true]);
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

  test('the files of two brains in one folder are refused, and FORMAT may be a step ahead or name the brain before its restore', async () => {
    const other = BRAINS.find(b => b.release === 'v0.60.773.0' && b.kind === 'brain')!, mixed = unpack({ ...NATIVE, FORMAT: other.FORMAT }, 'mixed'), sameFormat = unpack({ ...NATIVE, FORMAT: { ...NATIVE.FORMAT!, brain_id: other.FORMAT!.brain_id } }, 'mixed-same-format');
    for (const from of [mixed, sameFormat]) { expect(await failure(() => recoverRustBrain(from, `${from}-out`))).toBe('mixed_brains'); nothingLeft(`${from}-out`); }
    const restored = BRAINS.find(b => b.kind === 'restored')!, before = unpack({ ...restored, FORMAT: NATIVE.FORMAT }, 'before-restore'), ahead = unpack({ ...NATIVE, FORMAT: { ...NATIVE.FORMAT!, format_version: 28 } }, 'ahead');
    expect(await recoverRustBrain(before, `${before}-out`)).toMatchObject({ complete: true, brain_id: restored.FORMAT!.brain_id });
    expect(await recoverRustBrain(ahead, `${ahead}-out`)).toMatchObject({ complete: true, brain_id: NATIVE.FORMAT!.brain_id, format_version: 25 });
    expect(() => storedFormat(memoryTable([OPEN]), NATIVE.FORMAT as never)).toThrow(expect.objectContaining({ code: 'corrupt' }));
  });

  test.each(['pages', 'records', 'manifest'])('a write of %s that fails part way stops the export, and nothing is left behind', async part => {
    const from = unpack(NATIVE, `short-${part}`), out = `${from}-out`, { openSync, writeSync, writeFileSync: writeFile } = fs, files = new Map<number, string>(), full = (): Error => Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO', syscall: 'write' });
    let written = 0;
    const matches = (file: string): boolean => part !== 'manifest' && file.endsWith(part === 'pages' ? 'beta.md' : 'pages.jsonl');
    const spies = [
      spyOn(fs, 'openSync').mockImplementation(((file: string, ...rest: [string, number]) => { const fd = openSync(file, ...rest); files.set(fd, file); return fd; }) as typeof openSync),
      spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: Buffer, at: number, length: number) => { if (!matches(files.get(fd)!)) return writeSync(fd, data, at, length); if (written++) throw full(); return writeSync(fd, data, at, length - 4); }) as typeof writeSync),
      spyOn(fs, 'writeFileSync').mockImplementation(((file: string, ...rest: [string]) => { writeFile(file, ...rest); if (part === 'manifest' && file.endsWith('manifest.json')) { written++; throw full(); } }) as typeof writeFile),
    ];
    try { expect(await failure(() => recoverRustBrain(from, out))).toBe('EIO'); } finally { for (const spy of spies) spy.mockRestore(); }
    expect(written).toBeGreaterThan(0);
    nothingLeft(out);
  });

  test.each(['backup', 'shadow'] as const)('an export of an older state (%s) says so everywhere, and where to look first', kind => {
    const why = kind === 'backup' ? 'This is a backup from 2026-12-22T08:06:27\\.\\d+Z\\.' : 'This is a copy that shadow mode kept .* use it and import nothing from here\\.';
    const from = unpack(BRAINS.findLast(b => b.kind === kind)!, `dated-${kind}`), run = Bun.spawnSync(['bun', join(import.meta.dir, '..', 'scripts', 'recover-rust-brain.ts'), from, '--to', `${from}-out`]), said = new RegExp(`${why} .*pages-to-check/.*#look-first-pages-to-check`);
    expect(run.exitCode).toBe(0);
    expect(run.stderr.toString()).toMatch(said);
    expect(readFileSync(join(`${from}-out`, 'README.txt'), 'utf8')).toMatch(said);
    const manifest = JSON.parse(readFileSync(join(`${from}-out`, 'manifest.json'), 'utf8'));
    expect(manifest.check_first).toEqual([expect.stringMatching(new RegExp(`^${why}$`))]);
    expect(manifest.backup_made_at).toEqual(kind === 'backup' ? expect.stringMatching(/^2026-12-22T08:06:27/) : null);
    expect(existsSync(join(`${from}-out`, 'pages'))).toBe(false);
  });

  test('a format no release wrote, a folder that is no brain, a current backup and an existing output are refused', async () => {
    const newer = unpack({ ...NATIVE, FORMAT: { ...NATIVE.FORMAT!, format_version: 29 } }, 'newer'), out = join(work, 'refused-out');
    expect(await failure(() => recoverRustBrain(newer, out))).toBe('unknown_format');
    expect(await failure(() => recoverRustBrain(FIXTURES, out))).toBe('not_a_store');
    expect(await failure(() => recoverRustBrain(join(work, 'missing'), out))).toBe('not_a_store');
    const bare = unpack(NATIVE, 'no-format');
    rmSync(join(bare, 'FORMAT'));
    await expect(recoverRustBrain(bare, out)).rejects.toThrow('The file FORMAT is missing');
    writeFileSync(join(work, 'dump.sql'), 'SELECT 1;');
    await writeBackupArchive(join(work, 'pglite.backup'), { kind: 'gbrain-pglite' }, [{ path: 'dump.sql', file: join(work, 'dump.sql') }]);
    expect(await failure(() => recoverRustBrain(join(work, 'pglite.backup'), out))).toBe('not_a_rust_backup');
    nothingLeft(out);
    mkdirSync(out);
    expect(await failure(() => recoverRustBrain(unpack(NATIVE, 'exists'), out))).toBe('output_exists');
    expect(readdirSync(out)).toEqual([]);
  });

  test('the command says in its exit code whether the export is complete', () => {
    const run = (...args: string[]) => { const p = Bun.spawnSync(['bun', join(import.meta.dir, '..', 'scripts', 'recover-rust-brain.ts'), ...args]); return { code: p.exitCode, err: p.stderr.toString() }; };
    const good = unpack(NATIVE, 'cli-good'), older = unpack(NATIVE, 'cli-older', data => { data[64 + 128 * (data[9]! & 1) + 8]! ^= 1; data[9]! &= ~4; });
    expect(run()).toMatchObject({ code: 2 });
    expect(run(good, '--to', `${good}-out`)).toEqual({ code: 0, err: expect.stringMatching(/^Every page is marked private\..*recover-old-rust-brain\.md#let-your-agent-read-the-pages\n$/) });
    expect(readFileSync(join(`${good}-out`, 'README.txt'), 'utf8')).toContain('recover-old-rust-brain.md#let-your-agent-read-the-pages');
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
