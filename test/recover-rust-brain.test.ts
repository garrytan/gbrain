/**
 * scripts/recover-rust-brain.ts, the way out of a brain of the retired first Rust engine. The brains in
 * test/fixtures/old-rust-brains/ were written by published gbrain releases, one or more for every store format they had.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { claimHashes, exportRecords, newSummary, recoverRustBrain, type RecoverSummary } from '../scripts/recover-rust-brain.ts';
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
    expect(recordsOf(out, 'sources').map(l => [l.record.id, l.record.name, l.owner_only ?? false])).toEqual(expect.arrayContaining([['second', 'Second', marksUnknown], ['secretbox', 'Box', true]]));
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
    exportRecords(memoryTable([['Pdefault\0notes/x--y', '{"id":1,"source_id":"default","slug":"notes/x--y","type":"note","title":"X","frontmatter":{},"compiled_truth":"x","timeline":""}']]), hyphens, newSummary(NATIVE.FORMAT as never));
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
  const importable = ['notes/ok', 'notes/x--y', 'notes/x---y--z', 'notes/y-', 'notes/_u', '_index', 'readme', 'notes/readme', 'notes/a.md', 'notes/a.mdx', 'notes/v1.0.0', 'notes/a..b', 'notes/x.ts', 'notes/ünï', '日本/ノート', 'ops/a', 'raw/a', 'memory/members/m1', `notes/${'a'.repeat(200)}`, [...'abcdefghijklmnopqrstuvwxyz'].join('/')];
  const refused = ['notes/-lead', '-lead/x', 'skills/demo/skill', 'work/skills/x', 'skillpack.json', 'index', 'log', 'schema', 'notes/index', 'build/a', 'dist/a', 'vendor/a', 'node_modules/a', '.hidden/a', 'a./b', 'c:d', 'notes/[id]', 'notes/a b', 'Notes/A', 'notes/u\u0308', 'notes/a%20b', 'notes/a?b', "notes/it's", 'companies/aux', 'notes/nul.x', 'con', 'com1/x', `notes/${long}`, Array(33).fill('d').join('/')];
  const odd: Array<[string, boolean, object]> = [
    ['odd/no-title', true, { title: '' }], ['odd/empty', true, { compiled_truth: '' }], ['odd/crlf', true, { compiled_truth: 'a\r\nb' }], ['odd/rule-first', true, { compiled_truth: '---\nfoo: bar\n---\nbody' }], ['odd/frontmatter-slug', true, { frontmatter: { slug: 'other/place' } }], ['odd/quarantine', true, { frontmatter: { quarantine: {} } }],
    ['odd/zero-byte', false, { compiled_truth: 'a\0b' }], ['odd/visibility', false, { frontmatter: { visibility: 'Private' } }], ['odd/open-fence', false, { compiled_truth: 'x\n<!--- gbrain:facts:begin -->\n| broken' }],
    ['odd/id-1', true, { title: 'T', compiled_truth: 'same', frontmatter: { id: 'one' } }], ['odd/id-2', false, { title: 'T', compiled_truth: 'same', frontmatter: { id: 'one' } }], ['odd/id-3', true, { title: 'T', compiled_truth: 'other', frontmatter: { id: 'one' } }],
  ];
  const pages: Array<[string, object]> = [...[...importable, ...refused].map((slug): [string, object] => [slug, {}]), ...odd.map(([slug, , more]): [string, object] => [slug, more])];
  exportRecords(memoryTable(pages.map(([slug, more], i) => [`Pdefault\0${slug}`, JSON.stringify({ id: i + 1, source_id: 'default', slug, type: 'note', title: slug, frontmatter: {}, compiled_truth: `body of ${slug}`, timeline: '', tags: [], ...more })])), out, summary);
  const gbrain = async (...args: string[]): Promise<string> => { const run = await runCli(args, { home, cwd: home, timeoutMs: 110_000 }); expect(run.exitCode, run.stderr).toBe(0); return run.stdout; };
  await gbrain('init', '--pglite', '--no-embedding');
  const report = JSON.parse(await gbrain('import', join(out, 'pages', 'default'), '--source', 'default', '--no-embed', '--json'));
  const inBrain = (JSON.parse(await gbrain('list', '--json', '--limit', '500')) as Array<{ slug: string }>).map(p => p.slug), listed = summary.pages_by_id.map(p => p.slug);
  expect([...inBrain, ...listed].sort()).toEqual(pages.map(([slug]) => slug).sort());
  expect({ skipped: report.skipped, errors: report.errors, imported: report.imported }).toEqual({ skipped: 0, errors: 0, imported: inBrain.length });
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
    exportRecords(memoryTable([['Pdefault\0notes/a', '{"id":7,"source_id":"default","slug":"notes/a","type":"note","title":"A","frontmatter":{},"compiled_truth":"","timeline":""}'], [Buffer.concat([Buffer.from([0x62, 5]), id]), '{"body_storage":"segmented","body_generation":1,"body_bytes":9}']]), root, summary);
    expect([summary.complete, summary.exported.pages, summary.pages.live, summary.unreadable.map(u => u.reason)]).toEqual([false, 1, 0, ['notes/a: the page body is incomplete']]);
  });

  test('a page whose slug is no safe or free file name is kept by its id, inside the export', () => {
    const root = join(work, 'names'), summary = newSummary(NATIVE.FORMAT as never), slugs = ['a', 'a.md/b', '../../escaped', 'c:d', 'build/notes', 'notes/x--y', 'notes/x--y.md'];
    mkdirSync(root);
    exportRecords(memoryTable(slugs.map((slug, i) => [`Pdefault\0${slug}`, JSON.stringify({ id: i + 1, source_id: 'default', slug, type: 'note', title: slug, frontmatter: {}, compiled_truth: `body ${i}`, timeline: '' })])), root, summary);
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
    exportRecords(memoryTable([page(1, '../../outside'), page(2, '..'), page(3, 'a/../../../outside')]), root, summary);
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

  test('a fact is active only when nothing in the brain says otherwise', () => {
    const status = Object.fromEntries(exported('fact-status', [
      ...pageRows(1, 'default', 'notes/a'), ...pageRows(2, 'default', 'notes/gone', { deleted_at_us: 5 }), ...pageRows(3, 'default', 'notes/aside', { frontmatter: { quarantine: {} } }), ...pageRows(4, 'default', 'people/a'),
      fact(1, 'still true'), fact(2, 'expired', { expired_at_us: 1 }), fact(3, 'ended', { valid_until_us: 1 }), fact(4, 'ends later', { valid_until_us: 9e15 }),
      fact(5, 'Withdrawn, by name.'), withdrawal('withdrawn by name', 'people/a'), fact(6, 'first hash'), withdrawal('first hash', '*', 1), fact(7, 'other subject'), withdrawal('other subject', 'people/b'),
      fact(8, 'gone page', { source_markdown_slug: 'notes/gone' }), fact(9, 'derived from gone', { source_markdown_slug: null }), ['h\x0Afacts\x009\0pages\0default:notes/gone', '{}'], fact(10, 'aside', { source_markdown_slug: 'notes/aside' }),
      fact(11, 'queued'), ['h\x0Cfacts\x0011', '{}'], fact(12, '\u24B6 circled'), fact(13, 'no page', { entity_slug: 'bob' }), withdrawal('no page', 'people/b'),
      fact(14, 'read from a', { source_session: 'sync:notes/a.md' }), fact(15, 'read from a page since renamed', { source_session: 'sync:notes/old.md' }),
      fact(16, 'context names a deleted page', { source: 'sync:import', context: ' notes/gone.md extra' }), fact(17, 'context of a person', { source: 'user', context: 'notes/gone' }),
      fact(18, 'renamed, then deleted', { source_session: 'sync:notes/first.md' }), ['k\x06default\0notes/first\0notes/gone', ''], fact(19, 'renamed', { source_session: 'put_page:notes/second' }), ['k\x01default\0notes/second', '{"canonical_slug":"notes/a"}'],
      fact(20, 'renamed to a page that is gone', { source_session: 'sync:notes/a' , source_markdown_slug: 'people/a', source_id: 'other', entity_slug: null }), ...pageRows(5, 'other', 'notes/a'), ['k\x06other\0notes/a\0notes/missing', ''],
    ]).lines('facts').map(l => [l.record.id, l.status]));
    const gone = 'withdrawn_or_expired';
    expect(status).toEqual({ 1: 'active', 2: gone, 3: gone, 4: 'active', 5: gone, 6: gone, 7: 'active', 8: gone, 9: gone, 10: 'unconfirmed', 11: 'unconfirmed', 12: 'unconfirmed', 13: gone, 14: 'active', 15: 'unconfirmed', 16: gone, 17: 'active', 18: gone, 19: 'active', 20: 'unconfirmed' });
  });

  test('a take follows its page: only one whose page is still live and trusted is active', () => {
    const take = (id: number, page_id: number, active = true): [Buffer, string] => [Buffer.concat([Buffer.from([0x41, 0x01]), u64be(id)]), JSON.stringify({ id, page_id, claim: 'c', active })];
    const { lines } = exported('take-status', [
      ...pageRows(1, 'default', 'notes/a'), ...pageRows(2, 'default', 'notes/gone', { deleted_at_us: 5 }), ...pageRows(3, 'default', 'notes/aside', { frontmatter: { quarantine: {} } }), ...pageRows(4, 'default', 'notes/queued'), ['h\x0Cpages\x004', '{}'],
      take(1, 1), take(2, 1, false), take(3, 2), take(4, 2, false), take(5, 3), take(6, 4), take(7, 99), take(8, 1), ['h\x0Ctakes\x008', '{}'],
    ]);
    const gone = 'withdrawn_or_expired from a deleted page', aside = 'unconfirmed its page was set aside or waiting to be read again';
    expect(Object.fromEntries(lines('takes').map(l => [l.record.id, [l.status, l.status_reason].filter(Boolean).join(' ')]))).toEqual({ 1: 'active', 2: 'inactive', 3: gone, 4: 'inactive', 5: aside, 6: aside, 7: gone, 8: aside });
  });

  test('a record that names something still there and something gone does not count as open', () => {
    const row = (tag: number[], id: number, record: object): [Buffer, string] => [Buffer.concat([Buffer.from(tag), u64be(id)]), JSON.stringify({ id, source_id: 'default', ...record })];
    const unlabelled = (type: string, open: object, gone: object[], tag: number[]): void => {
      const all = [open, ...gone], { lines } = exported(`partly-gone-${type}`, [
        ['Sdefault', '{"id":"default","config":{}}'], ['Sbox', '{"id":"box","config":{"owner_only":true}}'], ...pageRows(1, 'default', 'open'), ...pageRows(2, 'default', 'open-too'), ...pageRows(3, 'box', 'boxed'), fact(1, 'open', { entity_slug: null, source_markdown_slug: 'open' }), fact(2, 'open', { entity_slug: null, source_markdown_slug: 'open' }),
        fact(3, 'its page is gone', { entity_slug: null, source_markdown_slug: 'purged' }), ...all.map((record, i) => row(tag, i + 10, record))]);
      expect(lines(type).map(l => l.owner_only)).toEqual([undefined, ...gone.map(() => 'unknown')]);
      if (type === 'open_loops') expect(lines('facts').map(l => l.owner_only)).toEqual([undefined, undefined, 'unknown']);
    };
    unlabelled('open_loops', { page_slug: 'open', counterparty_slug: 'open-too', fact_id: 1 }, [{ page_slug: 'open', fact_id: 999 }, { page_slug: 'purged', fact_id: 1 }, { page_slug: 'open', counterparty_slug: 'people/purged', fact_id: 1 }, { page_slug: 'open', fact_id: 3 }, {}], [0x46, 0x08]);
    unlabelled('links', { from_page_id: 1, to_page_id: 1, origin_page_id: null }, [{ from_page_id: 1, to_page_id: 999, origin_page_id: null }, { from_page_id: 999, to_page_id: 1 }, { from_page_id: 1, to_page_id: 2, origin_page_id: 999 }], [0x4C]);
    unlabelled('timeline_entries', { page_id: 1, event_page_id: null }, [{ page_id: 1, event_page_id: 999 }], [0x45]);
    unlabelled('decide_proposals', { new_fact_id: 1, old_fact_id: 2 }, [{ new_fact_id: 1, old_fact_id: 999 }, { new_fact_id: 999, old_fact_id: 2 }], [0x5A, 0x30]);
    unlabelled('fact_relink_attempts', { fact_id: 1, target_slug: 'open' }, [{ fact_id: 1, target_slug: 'purged' }, { fact_id: 999, target_slug: 'open' }], [0x46, 0x0A]);
    unlabelled('link_edge_proposals', { from_page_id: 1, a_to_page_id: 2, b_to_page_id: 1 }, [{ from_page_id: 1, a_to_page_id: 2, b_to_page_id: 999 }, { from_page_id: 1, a_to_page_id: 999, b_to_page_id: 2 }], [0x51, 0x04]);
    unlabelled('eval_candidates', { page_id: 1, retrieved_slugs: ['open', 'open-too'] }, [{ page_id: 1, retrieved_slugs: ['open', 'purged'] }, { retrieved_slugs: ['open'] }], [0x5A, 0x01]);
    const { lines } = exported('names-boxed', [['Sbox', '{"id":"box","config":{"owner_only":true}}'], ...pageRows(1, 'default', 'open'), ...pageRows(3, 'box', 'boxed'), row([0x51, 0x04], 1, { from_page_id: 1, a_to_page_id: 1, b_to_page_id: 3 }), row([0x4C], 1, { from_page_id: 1, to_page_id: 1, origin_page_id: 3 })]);
    expect([...lines('link_edge_proposals'), ...lines('links')].map(l => l.owner_only)).toEqual([true, true]);
  });

  test('a deleted page that only the owner could read has its own folder', () => {
    const { root, summary } = exported('deleted-boxed', [['Sbox', '{"id":"box","config":{"owner_only":true}}'], ...pageRows(1, 'default', 'gone', { deleted_at_us: 5 }), ...pageRows(4, 'default', 'gone-too', { deleted_at_us: 5 }), ...pageRows(2, 'box', 'gone', { deleted_at_us: 5 }), ...pageRows(3, 'box', 'here')]);
    expect(summary.pages).toEqual({ live: 0, owner_only: 1, deleted: 2, deleted_owner_only: 1 });
    expect(filesOf(root).filter(f => f.endsWith('.md'))).toEqual(['deleted-pages/default/gone-too.md', 'deleted-pages/default/gone.md', 'owner-only-deleted-pages/box/gone.md', 'owner-only-pages/box/here.md']);
  });

  test('a proposed link change and a page label guard are read, and name their pages', () => {
    const { summary, lines } = exported('edge-proposals', [...pageRows(1, 'default', 'a'), ...pageRows(2, 'default', 'b', { deleted_at_us: 5 }), [Buffer.concat([Buffer.from([0x51, 0x04]), u64be(1)]), '{"id":1,"source_id":"default","from_page_id":1,"a_to_page_id":2,"b_to_page_id":1,"link_type":"works_at"}'],
      [Buffer.concat([Buffer.from([0x51, 0x05]), u64be(1), u64be(2), u64be(1), Buffer.from('works_at\0hash')]), '1'], [Buffer.concat([Buffer.from([0x74, 0x0E]), u64be(1)]), '{"tier":"trusted","set_at_us":1}']]);
    expect([summary.complete, summary.exported.link_edge_proposals, summary.index_entries]).toEqual([true, 1, 3]);
    expect(lines('link_edge_proposals')[0]).toMatchObject({ from_slug: 'a', a_to_slug: 'b', a_to_deleted: true, b_to_slug: 'a' });
    expect(lines('page_label_guards')[0]).toMatchObject({ page_slug: 'a' });
  });

  test('every record of something owner-only says so, and one that cannot be tied to anything says unknown', () => {
    const key = (tag: number[], ...rest: Array<string | Buffer>): Buffer => Buffer.concat([Buffer.from(tag), ...rest.map(r => Buffer.from(r as string))]);
    const { root, lines } = exported('owner-only', [
      ['Sdefault', '{"id":"default","config":{}}'], ['Sbox', '{"id":"box","config":{"owner_only":true}}'], ['Schats', '{"id":"chats","config":{"kind":"imessage"}}'], ['Mowner_only_mark/pages/3', '1'],
      ...pageRows(1, 'default', 'open'), ...pageRows(2, 'box', 'boxed'), ...pageRows(3, 'default', 'marked'), ...pageRows(4, 'chats', 'chat'), ...pageRows(5, 'default', 'derived'), ['h\x0Apages\x005\0pages\x002', '{}'],
      [key([0x41, 0x01], u64be(1)), '{"id":1,"page_id":3,"active":true}'], [key([0x41, 0x01], u64be(2)), '{"id":2,"page_id":1,"active":true}'],
      [key([0x6B, 0x04], u64be(3)), '{"mode":"x"}'], [key([0x6B, 0x04], u64be(1)), '{"mode":"y"}'],
      [key([0x6B, 0x02], 'default\0nick\0marked\0frontmatter'), ''], [key([0x6B, 0x02], 'default\0other\0open\0frontmatter'), ''],
      fact(1, 'by session', { entity_slug: null, source_markdown_slug: 'open', source_session: 'put_page:marked' }), fact(2, 'by context', { entity_slug: null, source_markdown_slug: 'open', source: 'mcp:put_page', context: 'marked' }),
      fact(3, 'open', { entity_slug: null, source_markdown_slug: 'open' }), fact(4, 'page gone', { entity_slug: null, source_markdown_slug: 'open', source_session: 'sync:nowhere' }),
      ...[[1, { fact_id: 4 }], [2, { fact_id: 99 }], [3, { fact_id: 3 }], [4, { fact_id: 1 }]].map(([id, names]): [Buffer, string] => [key([0x46, 0x08], u64be(id as number)), JSON.stringify({ id, source_id: 'default', status: 'open', ...names as object })]),
      [key([0x41, 0x01], u64be(3)), '{"id":3,"page_id":99,"active":true}'],
      [key([0x62, 0x01], 'box\0', Buffer.alloc(32, 7)), '{"body":""}'], [key([0x62, 0x01], 'default\0', Buffer.alloc(32, 8)), '{"body":""}'],
    ]);
    expect(filesOf(join(root, 'pages'))).toEqual(['default/open.md']);
    expect(filesOf(join(root, 'owner-only-pages'))).toEqual(['box/boxed.md', 'chats/chat.md', 'default/derived.md', 'default/marked.md']);
    expect(lines('takes').map(l => l.owner_only)).toEqual([true, undefined, 'unknown']);
    expect(lines('open_loops').map(l => l.owner_only)).toEqual(['unknown', 'unknown', undefined, true]);
    expect(lines('facts').map(l => l.owner_only)).toEqual([true, true, undefined, 'unknown']);
    expect(lines('contextual_retrieval_state').map(l => [l.page_slug, l.owner_only])).toEqual([['open', undefined], ['marked', true]]);
    expect(lines('page_aliases').map(l => [l.key_parts![1], l.owner_only])).toEqual([['nick', true], ['other', undefined]]);
    expect(lines('page_body_segment_texts').map(l => l.owner_only)).toEqual([true, 'unknown']);
  });

  test('a brain with a global mark is exported as owner-only throughout', () => {
    const { root, summary, lines } = exported('global-mark', [['Mowner_only_mark/global/x', '1'], ['Sdefault', '{"id":"default","config":{}}'], ['Csearch.mode', 'x'], ...pageRows(1, 'default', 'open'), fact(1, 'a fact')]);
    expect([summary.owner_only_unknown, summary.pages.owner_only, filesOf(join(root, 'owner-only-pages')), ['facts', 'sources', 'config'].map(type => lines(type)[0]!.owner_only)]).toEqual([true, 1, ['default/open.md'], [true, true, true]]);
  });

  test('stored segments that were changed, or do not add up, are not exported as a page', () => {
    const text = Buffer.from('body'), sha = sha256(text), id = u64be(1);
    const rows = (body: string, bytes: number): Array<[string | Buffer, string]> => [...pageRows(1, 'default', 'a'), [Buffer.concat([Buffer.from([0x62, 5]), id]), JSON.stringify({ body_storage: 'segmented', body_generation: 1, body_bytes: bytes })],
      [Buffer.concat([Buffer.from([0x62, 2]), id]), JSON.stringify({ pageId: 1, genFrom: 1, genTo: null, seq: 0, region: 'truth', sourceId: 'default', sha256: sha, stagingId: null })], [Buffer.concat([Buffer.from([0x62, 1]), Buffer.from('default\0'), Buffer.from(sha, 'hex')]), JSON.stringify({ body })]];
    expect(exported('segments-whole', rows(text.toString('hex'), 4)).summary).toMatchObject({ complete: true, pages: { live: 1 } });
    expect(exported('segments-changed', rows(Buffer.from('b0dy').toString('hex'), 4)).summary.unreadable.map(u => u.reason)).toEqual(['a: segment 0 of the page body is missing or damaged']);
    expect(exported('segments-short', rows(text.toString('hex'), 5)).summary.unreadable.map(u => u.reason)).toEqual(['a: the page body is incomplete']);
    expect(exported('segments-empty', [...pageRows(1, 'default', 'a'), [Buffer.concat([Buffer.from([0x62, 5]), id]), '{"body_storage":"segmented","body_generation":2,"body_bytes":0}']]).summary).toMatchObject({ complete: true, pages: { live: 1 } });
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
