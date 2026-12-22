/**
 * scripts/recover-rust-brain.ts, the way out of a brain of the retired first Rust engine. The brains in
 * test/fixtures/old-rust-brains/ were written by published gbrain releases, one or more for every store format they had.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { exportRecords, newSummary, recoverRustBrain, type RecoverSummary } from '../scripts/recover-rust-brain.ts';
import { openRedbTable, xxh3, type RedbTable } from '../scripts/lib/redb-reader.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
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

test('the fixtures cover every store format a release wrote', () => {
  expect([...new Set(BRAINS.flatMap(b => b.FORMAT?.format_version ?? []))].sort((a, b) => a - b)).toEqual([7, 19, 20, 25, 26, 28]);
  for (const brain of BRAINS) expect(sha256(bytesOf(brain))).toBe(brain.sha256);
});

for (const brain of BRAINS) describe(brain.file, () => {
  let from: string, out: string, summary: RecoverSummary;
  /** v0.60.773.0 could not write a page stored in segments, and a shadow copy it seeded does not record which rows are owner-only. */
  const segmented = brain.release !== 'v0.60.773.0', marksUnknown = brain.release === 'v0.60.773.0' && brain.kind === 'shadow';
  beforeAll(() => {
    from = unpack(brain, brain.file.replace('.gz', ''));
    out = `${from}-out`;
    summary = recoverRustBrain(from, out);
  });
  const folder = (page: string): string => marksUnknown && page === 'pages' ? 'owner-only-pages' : page;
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
    const parsed = parseMarkdown(readFileSync(join(out, 'pages', 'default', `${SEGMENTED.slug}.md`), 'utf8'), 'x.md');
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
    expect(recordsOf(out, 'sources').map(l => [l.record.id, l.record.name, l.owner_only ?? false])).toEqual(expect.arrayContaining([['second', 'Second', false], ['secretbox', 'Box', true]]));
  });
});

describe('pages/ in a current brain', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' }); await engine.initSchema(); }, 60_000);
  afterAll(() => engine.disconnect());

  test('every page imports with its text, title, timeline and frontmatter', async () => {
    const out = join(work, 'import-out'), root = join(out, 'pages', 'default');
    recoverRustBrain(unpack(NATIVE, 'import'), out);
    for (const file of filesOf(root)) expect(await importFromFile(engine, join(root, file), file, { noEmbed: true })).toMatchObject({ status: 'imported' });
    const alice = await engine.getPage('people/alice-example', { sourceId: 'default' });
    expect({ title: alice!.title, compiled_truth: alice!.compiled_truth, timeline: alice!.timeline, role: alice!.frontmatter.role }).toEqual({ title: PAGES[0].title, compiled_truth: PAGES[0].compiled_truth, timeline: PAGES[0].timeline, role: 'engineer' });
    expect((await engine.getPage(SEGMENTED.slug, { sourceId: 'default' }))!.compiled_truth).toBe(SEGMENTED.truth.join('').trimEnd());
  });
});

describe('what it cannot read', () => {
  const failure = (run: () => unknown): string | undefined => { try { run(); return undefined; } catch (e) { return (e as { code?: string }).code; } };
  const nothingLeft = (out: string): void => { expect(existsSync(out)).toBe(false); expect(existsSync(`${out}.partial`)).toBe(false); };
  const memoryTable = (rows: Array<[string | Buffer, string | Buffer]>): RedbTable => {
    const pairs = rows.map(([k, v]) => [Buffer.from(k), Buffer.from(v)] as [Buffer, Buffer]).sort(([a], [b]) => Buffer.compare(a, b));
    return { length: pairs.length, entries: function* (prefix) { for (const pair of pairs) if (!prefix || pair[0].subarray(0, prefix.length).equals(prefix)) yield pair; }, close: () => {} };
  };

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
    const root = join(work, 'names'), summary = newSummary(NATIVE.FORMAT as never), slugs = ['a', 'a.md/b', '../../escaped', 'c:d'];
    mkdirSync(root);
    exportRecords(memoryTable(slugs.map((slug, i) => [`Pdefault\0${slug}`, JSON.stringify({ id: i + 1, source_id: 'default', slug, type: 'note', title: slug, frontmatter: {}, compiled_truth: `body ${i}`, timeline: '' })])), root, summary);
    expect([summary.complete, summary.pages.live]).toEqual([true, 4]);
    const files = filesOf(join(root, 'pages')), byId = files.filter(f => f.startsWith('_by-id/'));
    expect([files.length, byId.length]).toEqual([4, 3]);
    expect(byId.map(f => parseMarkdown(readFileSync(join(root, 'pages', f), 'utf8'), f).slug).sort()).toEqual(slugs.filter(s => files.includes(`default/${s}.md`) === false).sort());
    expect(existsSync(join(work, 'escaped.md'))).toBe(false);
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

  test('a damaged record file is refused and nothing is left behind', () => {
    const from = unpack(NATIVE, 'damaged', data => { data[data.lastIndexOf('Alice prefers coffee')]! ^= 1; });
    expect(failure(() => recoverRustBrain(from, `${from}-out`))).toBe('corrupt');
    nothingLeft(`${from}-out`);
  });

  test('when the newest save is damaged, the one before it is exported and the export is not complete', () => {
    const from = unpack(NATIVE, 'half-written', data => { data[64 + 128 * (data[9]! & 1) + 8]! ^= 1; data[9]! &= ~4; });
    const summary = recoverRustBrain(from, `${from}-out`);
    expect([summary.complete, summary.unreadable.map(u => u.kind)]).toEqual([false, ['newest save']]);
    expect(summary.pages.live).toBeGreaterThan(0);
  });

  test('a format no release wrote, a folder that is no brain, a current backup and an existing output are refused', () => {
    const newer = unpack({ ...NATIVE, FORMAT: { ...NATIVE.FORMAT!, format_version: 29 } }, 'newer'), out = join(work, 'refused-out');
    expect(failure(() => recoverRustBrain(newer, out))).toBe('unknown_format');
    expect(failure(() => recoverRustBrain(FIXTURES, out))).toBe('not_a_store');
    expect(failure(() => recoverRustBrain(join(work, 'missing'), out))).toBe('not_a_store');
    const manifest = Buffer.from('{"kind":"gbrain-pglite","format_version":1,"entries":[]}'), length = Buffer.alloc(4);
    length.writeUInt32BE(manifest.length);
    writeFileSync(join(work, 'pglite.backup'), Buffer.concat([Buffer.from('GBRAIN-BACKUP-1\n'), length, manifest]));
    expect(['not_a_rust_backup', 'invalid_backup']).toContain(failure(() => recoverRustBrain(join(work, 'pglite.backup'), out))!);
    nothingLeft(out);
    mkdirSync(out);
    expect(failure(() => recoverRustBrain(unpack(NATIVE, 'exists'), out))).toBe('output_exists');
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
