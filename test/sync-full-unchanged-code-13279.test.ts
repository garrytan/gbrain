import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runSources } from '../src/commands/sources.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MANAGED_SYNC_PASS_OP } from '../src/core/persistence/sync-pass-row.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const commit = (root: string, message: string) => { git(root, 'add', '.'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message); };
const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const log = console.log; console.log = () => {};
  try { return await run(); } finally { console.log = log; }
};
const CODE = ['lib/gamma-example.go', 'src/alpha-example.ts', 'src/beta-example.py'];
const files: Record<string, string> = { 'src/alpha-example.ts': 'export const alpha = 1;\n', 'src/beta-example.py': 'beta = 2\n', 'lib/gamma-example.go': 'package lib\n',
  'notes/example.md': '---\ntype: concept\ntitle: Example\n---\n\nAn unchanged note.\n' };
const write = (root: string, changed: Record<string, string>) => {
  for (const [path, text] of Object.entries(changed)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
};
const setup = ({ root }: { root: string }) => { git(root, 'init', '-q'); write(root, files); commit(root, 'example files'); };

async function sync(engine: BrainEngine, full = false) {
  const result = await quiet(() => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, ...(full ? { full } : {}) }));
  return { status: result.status, reason: result.reason ?? null, remaining: result.pass?.remaining ?? 0 };
}
const heldPaths = async (engine: BrainEngine) => (await engine.executeRaw<{ path: string; code: string }>(
  "SELECT completed_keys->0->>'path' AS path, completed_keys->0->>'code' AS code FROM op_checkpoints WHERE op='sync-hold' ORDER BY 1")).map(row => `${row.code} ${row.path}`);
const lastCommit = async (engine: BrainEngine) => (await engine.executeRaw<{ last_commit: string | null }>("SELECT last_commit FROM sources WHERE id='default'"))[0]!.last_commit;
/** Vectors for the pages of `paths`, as `gbrain embed` leaves them (no provider call). */
const embed = (engine: BrainEngine, paths: string[]) => engine.executeRaw(`UPDATE content_chunks SET embedded_at=now(), embedding=(SELECT ('['||string_agg('0.1',',')||']')::vector
    FROM generate_series(1,(SELECT atttypmod FROM pg_attribute WHERE attrelid='content_chunks'::regclass AND attname='embedding')))
  WHERE page_id IN (SELECT id FROM pages WHERE source_path=ANY($1::text[]))`, [paths]);
const embeddedCode = async (engine: BrainEngine) => (await engine.executeRaw<{ path: string }>(`SELECT DISTINCT p.source_path AS path FROM pages p JOIN content_chunks c ON c.page_id=p.id
  WHERE c.embedding IS NOT NULL AND p.source_path=ANY($1::text[]) ORDER BY 1`, [CODE])).map(row => row.path);
const patchObligations = (engine: BrainEngine, patch: Record<string, unknown>) => engine.executeRaw(
  `UPDATE op_checkpoints SET completed_keys=jsonb_build_array(jsonb_set(completed_keys->0,'{obligations}',(completed_keys->0->'obligations')||$2::text::jsonb)) WHERE op=$1`,
  [MANAGED_SYNC_PASS_OP, JSON.stringify(patch)]);
const mismatch = (root: string, streak: number) => Object.fromEntries(CODE.map(path => [path, { level: git(root, 'rev-parse', `HEAD:${path}`), streak }]));

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  // Value: protects=`gbrain sync --full` of an already synced `code` or `auto` source finishes with no, some or all code files
  //   embedded, and the plain syncs after it stay up to date (#13279); fails_when=the no-op waiver of a code file records no
  //   import provenance, so the open full episode finds the file again every round: partial / not_converged on this and every
  //   later sync, then a settle_mismatch hold; why_new=#8047's test covers a first import, which publishes every file and
  //   never takes the waiver; seam=vectors are written by SQL instead of an embedding provider; no_claim=working-tree sync
  for (const strategy of ['code', 'auto']) test(`#13279 ${backend}: sync --full of an unchanged ${strategy} source finishes whatever is embedded`, () => managedBrain(async ({ engine, root }) => {
    await quiet(() => runSources(engine, ['set-strategy', 'default', strategy]));
    expect((await sync(engine)).status).toBe('first_sync');
    for (const embedded of [[], CODE.slice(0, 1), CODE]) {
      await embed(engine, embedded);
      expect(await embeddedCode(engine)).toEqual([...embedded].sort());
      expect({ embedded: embedded.length, ...await sync(engine, true) }).toEqual({ embedded: embedded.length, status: 'synced', reason: null, remaining: 0 });
      expect(await sync(engine)).toEqual({ status: 'up_to_date', reason: null, remaining: 0 });
    }
    expect(await heldPaths(engine)).toEqual([]);
    write(root, { 'src/alpha-example.ts': 'export const alpha = 3;\n' });
    commit(root, 'one change');
    expect(await sync(engine)).toEqual({ status: 'synced', reason: null, remaining: 0 });
    expect(await lastCommit(engine)).toBe(git(root, 'rev-parse', 'HEAD'));
    expect((await engine.getPage('src-alpha-example-ts', { sourceId: 'default' }))?.compiled_truth).toContain('alpha = 3');
    expect(await sync(engine, true)).toEqual({ status: 'synced', reason: null, remaining: 0 });
    expect(await sync(engine)).toEqual({ status: 'up_to_date', reason: null, remaining: 0 });
  }, { databaseUrl, setup }), 240_000);

  // Value: protects=a brain an older gbrain left stuck recovers: an unfinished full sync ends with the next plain sync, and
  //   files already on hold are released by `gbrain sources retry-held` and one sync, after which `--full` finishes (#13279);
  //   fails_when=the waiver that settles a stuck or retried code file leaves it without the episode's record or keeps its
  //   hold; why_new=no test covers a stuck episode or a settle_mismatch hold of a code file; seam=the older gbrain's pass row
  //   (its open episode and mismatch streaks) is written by SQL; no_claim=holds that recover without retry-held
  test(`#13279 ${backend}: a source an older gbrain left stuck recovers`, () => managedBrain(async ({ engine, root }) => {
    await quiet(() => runSources(engine, ['set-strategy', 'default', 'code']));
    expect((await sync(engine)).status).toBe('first_sync');
    await patchObligations(engine, { mismatch: mismatch(root, 1), not_converged_streak: 1, episode: { opened_at: new Date().toISOString(), full_id: '00000000-0000-4000-8000-000000013279',
      selection: { exclude: [], includeHidden: [], strategy: 'code', srcSubpath: null, mode: 'committed' }, inherited: { noEmbed: true, noExtract: true, noSchemaPack: false, from: 'flag' } } });
    expect(await sync(engine)).toEqual({ status: 'synced', reason: null, remaining: 0 });
    expect(await sync(engine)).toEqual({ status: 'up_to_date', reason: null, remaining: 0 });

    await patchObligations(engine, { mismatch: mismatch(root, 3) });
    await sync(engine, true);
    expect(await heldPaths(engine)).toEqual(CODE.map(path => `settle_mismatch ${path}`));
    await quiet(() => runSources(engine, ['retry-held', 'default']));
    expect(await sync(engine)).toEqual({ status: 'synced', reason: null, remaining: 0 });
    expect(await heldPaths(engine)).toEqual([]);
    expect(await sync(engine, true)).toEqual({ status: 'synced', reason: null, remaining: 0 });
    expect(await sync(engine)).toEqual({ status: 'up_to_date', reason: null, remaining: 0 });
    expect(await heldPaths(engine)).toEqual([]);
  }, { databaseUrl, setup }), 240_000);
}
