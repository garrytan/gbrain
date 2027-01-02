/**
 * A note that GBrain saves again can be opened by the same people as before, whichever command saves it.
 * Seams: none; real files and permissions, real operations on PGLite and Postgres. The writers with a fixture of their own
 * are checked by `typedDuring` (test/helpers/typed-late.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { atomicStagingPath, atomicWriteFileSync, replaceUnchangedFileSync, writeInPlaceOf } from '../src/core/atomic-write.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { writeFactsToFence } from '../src/core/facts/fence-write.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { beforeStagePath, stageBeforeCopy, stageStreamedContent } from '../src/core/persistence/large-file.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { writePageFile } from '../src/core/replace-file.ts';
import { writeTimelineEntryThrough } from '../src/core/timeline-write-through.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { accessOf, limitAccess } from './helpers/file-access.ts';
import { withEnv } from './helpers/with-env.ts';
import { page, withRefreshFixture } from './helpers/worktree-refresh-fixture.ts';

let base: string, file: string;
beforeAll(() => { base = mkdtempSync(join(tmpdir(), 'gbrain-permissions-')); });
afterAll(() => rmSync(base, { recursive: true, force: true }));
beforeEach(() => { file = join(mkdtempSync(join(base, 'case-')), 'note.md'); writeFileSync(file, 'Before.\n'); });
const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: base }, run);

describe('a file that is replaced', () => {
  const WRITERS: Record<string, () => unknown> = {
    writePageFile: () => inHome(async () => writePageFile(file, 'After.\n', sha256('Before.\n'))),
    atomicWriteFileSync: () => atomicWriteFileSync(file, 'After.\n'),
    replaceUnchangedFileSync: () => replaceUnchangedFileSync(file, Buffer.from('Before.\n'), Buffer.from('After.\n'), `${file}.before`),
  };
  for (const [name, write] of Object.entries(WRITERS)) test(`keeps its permissions (${name})`, async () => {
    for (const mode of [0o600, 0o640, 0o664, 0o444]) {
      writeFileSync(file, 'Before.\n'); chmodSync(file, mode);
      await write();
      expect([readFileSync(file, 'utf8'), accessOf(file)]).toEqual(['After.\n', mode.toString(8)]);
      rmSync(file);
    }
    writeFileSync(file, 'Before.\n');
    const access = limitAccess(file);
    await write();
    expect([readFileSync(file, 'utf8'), accessOf(file)]).toEqual(['After.\n', access]);
  });

  test('does not take over those of its folder for new files', () => {
    chmodSync(file, 0o600);
    limitAccess(dirname(file));
    atomicWriteFileSync(file, 'After.\n');
    expect(accessOf(file)).toBe('600');
  });

  test('can be opened by its owner alone when the save asks for that', () => {
    limitAccess(file); chmodSync(file, 0o640);
    atomicWriteFileSync(file, 'After.\n', { mode: 0o600 });
    expect(accessOf(file)).toBe('600');
  });

  test('keeps its group', () => {
    const mine = statSync(file).gid, other = process.getgroups!().find(gid => gid !== mine);
    if (other === undefined) return;
    chownSync(file, -1, other); chmodSync(file, 0o640);
    atomicWriteFileSync(file, 'After.\n');
    expect([statSync(file).gid, accessOf(file)]).toEqual([other, '640']);
  });

  test('has its permissions before it holds any text, whatever a stopped run left under that name', () => {
    const staged = `${file}.tmp`, access = limitAccess(file);
    writeFileSync(staged, 'old'); chmodSync(staged, 0o644);
    writeInPlaceOf(file, staged, 'After.\n');
    expect([readFileSync(staged, 'utf8'), accessOf(staged)]).toEqual(['After.\n', access]);
  });

  test('keeps them when its text comes in pieces, and so does the copy for taking a save back', async () => {
    const text = Buffer.from('After.\n'), access = limitAccess(file), mode = statSync(file).mode & 0o7777;
    const after = { path: atomicStagingPath(file), hash: sha256(text), bytes: text.length }, before = { path: beforeStagePath(file), hash: sha256('Before.\n'), bytes: 8 };
    await stageStreamedContent(null as never, file, { bytes: after.bytes, hash: after.hash, async *pieces() { yield text; } } as never, after, mode);
    expect(await stageBeforeCopy(file, before, mode)).toBe(true);
    expect([accessOf(after.path), accessOf(before.path), readFileSync(before.path, 'utf8')]).toEqual([access, access, 'Before.\n']);
  });
});

const postgres = process.env.DATABASE_URL;
if (postgres) assertSafeE2eDatabaseUrl(postgres);
for (const kind of ['pglite', ...(postgres ? ['postgres'] : [])]) describe(`a note that an operation saves, ${kind}`, () => {
  let engine: BrainEngine;
  beforeAll(async () => {
    engine = kind === 'pglite' ? new PGLiteEngine() : new PostgresEngine();
    await engine.connect(kind === 'pglite' ? {} : { database_url: postgres! });
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('put_page and add_timeline_entry by an agent, remember and forget on a managed brain', () => withRefreshFixture(engine, async f => {
    await f.put(f.alpha, 'people/alice-example', page('Alice', 'Alice likes tea.').replace('type: note', 'type: person'));
    const note = join(f.root, 'alpha/people/alice-example.md'), access = limitAccess(note), agent = { ...f.ctx(f.alpha), remote: true };
    const call = async (name: string, params: Record<string, unknown>, ctx = f.ctx(f.alpha)) => {
      const before = readFileSync(note, 'utf8');
      const answer = await operationsByName[name]!.handler(ctx, { ...params, request_id: randomUUID() }) as Record<string, unknown>;
      expect([name, accessOf(note)]).toEqual([name, access]);
      expect(readFileSync(note, 'utf8'), JSON.stringify(answer)).not.toBe(before);
      return answer;
    };
    const { revision } = await operationsByName.get_page!.handler(f.ctx(f.alpha), { slug: 'people/alice-example' }) as { revision: unknown };
    await call('put_page', { slug: 'people/alice-example', expected_revision: String(revision), content: page('Alice', 'Alice likes coffee.').replace('type: note', 'type: person') }, agent);
    await call('add_timeline_entry', { slug: 'people/alice-example', date: '2026-07-15', summary: 'A milestone', source: 'notes' }, agent);
    const fact = await call('remember', { fact: 'Alice lives in Example Town', entity: 'people/alice-example', provenance: 'notes' });
    await call('forget', { id: String(fact.id) });
  }), 180_000);

  test('facts, a timeline entry and a withdrawn fact on a brain without the managed writer', () => inHome(async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    _resetWriteThroughCacheForTest();
    const id = `plain-${randomUUID().slice(0, 8)}`, root = join(dirname(file), 'brain'), slug = 'people/alice-example', note = join(root, `${slug}.md`);
    mkdirSync(dirname(note), { recursive: true });
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [id, root]);
    writeFileSync(note, page('Alice', 'Alice likes tea.'));
    await importFromContent(engine, slug, readFileSync(note, 'utf8'), { noEmbed: true, sourceId: id, sourcePath: `${slug}.md` });
    const access = limitAccess(note);
    const facts = await writeFactsToFence(engine, { sourceId: id, localPath: root, slug, resolutionSource: 'exact_page' }, [{ fact: 'Alice founded widget-co', kind: 'fact', notability: 'high', source: 'notes', visibility: 'world', confidence: 1, validFrom: new Date('2017-01-01'), embedding: null, sessionId: null }]);
    expect([readFileSync(note, 'utf8').includes('widget-co'), accessOf(note)]).toEqual([true, access]);
    expect(await writeTimelineEntryThrough(engine, slug, id, { date: '2026-07-15', summary: 'A milestone', source: 'notes' })).toMatchObject({ handled: true });
    expect([readFileSync(note, 'utf8').includes('A milestone'), accessOf(note)]).toEqual([true, access]);
    expect((await forgetFactInFence(engine, facts.ids[0]!, { sourceId: id })).ok).toBe(true);
    expect([readFileSync(note, 'utf8').includes('~~'), accessOf(note)]).toEqual([true, access]);
    expect(readdirSync(dirname(note))).toEqual(['alice-example.md']);
  }), 120_000);
});
