/**
 * Engine parity: `gbrain auth local-writer list` and `register` through writer administration and the CLI command,
 * on PGLite, Postgres and the Rust engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: list pages the registrations by id descending, revoked ones included, with the same rows and the same
 *    `next` cursor on every engine, and never shows a credential hash (member result, administration result, CLI text,
 *    CLI --json). Register is idempotent for the same grant, refuses a different grant with writer_regrant_required,
 *    and refuses an archived or unknown source in --source-ids.
 *  - Regression: administration read the writers, the active sources and an existing grant with raw SQL, which a Rust
 *    brain refuses (engine_capability_missing): list, register and the source check all failed on Rust.
 *  - Why existing coverage misses it: auth-local-writer-dry-run.test.ts runs the CLI on PGLite only, and the store
 *    tests read one writer by id; nothing listed writers or registered one on Rust.
 *  - Seam: real engines under a scratch GBRAIN_HOME; the writers are typed insertLocalWriterRow rows with mixed-case
 *    ids, so text order and UUID order differ, and one is revoked through revokeLocalWriterRow.
 *  - Two cases: the first uses only administration, the CLI and members the base already had, so on the base it passes
 *    on PGLite and Postgres and fails on Rust alone; the second pins the listLocalWriters member itself, including the
 *    cursor spellings `$1::uuid` accepts and the ones it refuses.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect } from 'bun:test';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { runPersistenceAdminCli } from '../../src/commands/persistence-admin.ts';
import { setStdoutCapture } from '../../src/core/cli-force-exit.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';

const { parityTest } = parityArms(testBackends());
/** The arms this file ran; with GBRAIN_TEST_REQUIRE_ALL_ENGINES=1 (the CI step) a missing arm fails instead of passing on fewer. */
const armsRan = { admin: new Set<string>(), member: new Set<string>() };
afterAll(() => {
  if (process.env.GBRAIN_TEST_REQUIRE_ALL_ENGINES !== '1') return;
  for (const ran of Object.values(armsRan)) expect([...ran].sort()).toEqual(['pglite', 'postgres', 'rust']);
});

/** As text "BBBB…" sorts before "aaaa…" and "9999…" before both; as UUIDs the order is 9 < a < b < c. */
const WRITERS = [
  { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', lane: 'cli' },
  { id: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB', lane: 'stdio' },
  { id: '99999999-9999-4999-8999-999999999999', lane: 'cli' },
  { id: 'Cccccccc-cccc-4ccc-8ccc-cccccccccccc', lane: 'stdio' },
] as const;
const HASH = (i: number) => `secret-credential-hash-${i}`;
/** The writer ids in UUID order, descending: the order every list must return. */
const IDS = ['cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  '99999999-9999-4999-8999-999999999999'];
const GRANT = { sourceIds: ['work'], operations: null, scopes: ['read'], slugPrefixes: null };

/** A listed row with its timestamps reduced to set/null, so the arms compare; it fails on a field the list must not carry. */
function listed(row: Record<string, unknown>) {
  expect(Object.keys(row).sort()).toEqual(['created_at', 'grant_ceiling', 'id', 'lane', 'revoked_at']);
  const { created_at: created, revoked_at: revoked, ...rest } = row;
  return { ...rest, created_at: created instanceof Date || typeof created === 'string' ? 'set' : created,
    revoked_at: revoked === null ? null : revoked instanceof Date || typeof revoked === 'string' ? 'set' : revoked };
}

/** Seeds the four writers (the last one revoked) under a scratch GBRAIN_HOME with sources work and old (archived). */
async function withSeededBrain<T>(engine: Parameters<Parameters<typeof parityTest>[2]>[0], backend: string,
  run: (home: string) => Promise<T>): Promise<T> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-local-writer-admin-')));
  try {
    return await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', embedding_disabled: true }));
      await createSource(engine, backend as never, 'work');
      await createSource(engine, backend as never, 'old');
      await archiveSource(engine, backend as never, 'old');
      for (const [i, w] of WRITERS.entries()) {
        expect(await engine.insertLocalWriterRow({ id: w.id, lane: w.lane, credentialHash: HASH(i), grant: GRANT })).toBe(true);
      }
      expect(await engine.revokeLocalWriterRow(WRITERS[3].id)).toBe(true);
      return await run(home);
    });
  } finally {
    await disposePersistenceConsumer(engine);
    rmSync(home, { recursive: true, force: true });
  }
}

/** No text names a credential hash, an inserted one or `extra` (the registered writer's credential and its hash). */
function expectNoSecrets(texts: string[], extra: string[] = []) {
  const secrets = [...WRITERS.map((_, i) => HASH(i)), ...extra];
  for (const t of texts) {
    expect(t).not.toContain('credential_hash');
    for (const secret of secrets) expect(t).not.toContain(secret);
  }
}

describe('engine parity: local writer list and register through writer administration', () => {
  parityTest('list pages writers by UUID order with revoked rows and no credential hash; register keeps one grant per lane', {
    // Only the seed members: on a base whose administration read with raw SQL, this case passes on PGLite and
    // Postgres and fails on Rust alone.
    methods: ['insertLocalWriterRow', 'revokeLocalWriterRow'],
    timeout: 180_000,
  }, async (engine, backend) => withSeededBrain(engine, backend, async home => {
    const out: Record<string, unknown> = {};
    const texts: string[] = [];
    const cli = async (args: string[]) => {
      let stdout = '', stderr = '';
      const err = process.stderr.write;
      process.stderr.write = ((chunk: unknown) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
      setStdoutCapture(text => { stdout += text; });
      try { await runPersistenceAdminCli('local-writer', args, engine); } finally { setStdoutCapture(null); process.stderr.write = err; }
      texts.push(stdout, stderr);
      return { stdout: JSON.parse(stdout) as unknown, stderr };
    };
    const refusal = async (run: () => Promise<unknown>) => {
      try { await run(); return { refused: null }; } catch (e) { return { refused: (e as { code?: string }).code ?? String(e), message: (e as Error).message, suggestion: (e as { suggestion?: string }).suggestion ?? null }; }
    };
    type Page = { writers: Record<string, unknown>[]; next: string | null };
    const page = (doc: unknown) => { const d = doc as Page; return { writers: d.writers.map(listed), next: d.next }; };

    // Administration with a page boundary at 2: the cursor is the last id of the page.
    const page1 = await runPersistenceAdministration(engine, 'local_writer_list', { limit: 2 }) as Page;
    const page2 = await runPersistenceAdministration(engine, 'local_writer_list', { limit: 2, before: page1.next! }) as Page;
    texts.push(JSON.stringify(page1), JSON.stringify(page2));
    out.page1 = page(page1);
    out.page2 = page(page2);
    // The CLI prints the same document as text and with --json; the cursor round-trips through --before.
    const text = await cli(['list', '--limit', '1']);
    const json = await cli(['list', '--limit', '1', '--json']);
    const after = await cli(['list', '--limit', '3', '--before', (json.stdout as { next: string }).next, '--json']);
    out.cli = { text: page(text.stdout), json: page(json.stdout), after: page(after.stdout), stderr: [text.stderr, json.stderr, after.stderr] };

    // Register: once, the same grant again, then a different grant, an archived source and an unknown one.
    const register = (params: Record<string, unknown>) => runPersistenceAdministration(engine, 'local_writer_register', { lane: 'cli', ...params });
    const first = await register({ source_ids: ['work'], scopes: ['read'] }) as { id: string };
    const again = await register({ source_ids: ['work'], scopes: ['read'] }) as { id: string };
    texts.push(JSON.stringify(first), JSON.stringify(again));
    out.register = {
      first: { ...first, id: 'fresh' },
      again: { ...again, id: again.id === first.id ? 'same' : 'different' },
      regrant: await refusal(() => register({ source_ids: ['work'], scopes: ['read', 'write'] })),
      archived: await refusal(() => register({ source_ids: ['old'] })),
      unknown: await refusal(() => register({ source_ids: ['work', 'nope-source'] })),
    };
    // The registered writer is listed with the others, through administration.
    const all = await runPersistenceAdministration(engine, 'local_writer_list', { limit: 10 }) as Page;
    texts.push(JSON.stringify(all));
    out.registeredIn = all.writers.some(row => row.id === first.id);
    out.all = all.writers.filter(row => row.id !== first.id).map(listed);

    // What every engine must do, so equal arms cannot all be wrong together.
    expect((out.all as Array<{ id: string; revoked_at: unknown }>).map(row => [row.id, row.revoked_at])).toEqual(
      [[IDS[0], 'set'], [IDS[1], null], [IDS[2], null], [IDS[3], null]]);
    expect([page1.writers.map(row => row.id), page1.next, page2.writers.map(row => row.id), page2.next]).toEqual([IDS.slice(0, 2), IDS[1], IDS.slice(2), null]);
    expect((json.stdout as { next: string }).next).toBe(IDS[0]);
    expect(text.stdout).toEqual(json.stdout);
    expect((after.stdout as Page).writers.map(row => row.id)).toEqual(IDS.slice(1));
    expect(out.register).toMatchObject({ first: { registered: true, lane: 'cli', replaced: false }, again: { registered: true, id: 'same' },
      regrant: { refused: 'writer_regrant_required' } });
    expect((out.register as Record<string, { refused: unknown; suggestion?: string }>).archived.suggestion).toContain('old is not an active source');
    expect((out.register as Record<string, { refused: unknown; suggestion?: string }>).unknown.suggestion).toContain('nope-source is not an active source');
    expect(out.registeredIn).toBe(true);
    // The privacy pin: no output names a credential hash, the inserted ones or the registered writer's.
    const files = readdirSync(join(home, '.gbrain'), { recursive: true }).map(String).filter(f => f.endsWith('.cli.json'));
    expect(files.length).toBe(1);
    const credential = (JSON.parse(readFileSync(join(home, '.gbrain', files[0]), 'utf8')) as { credential: string }).credential;
    expectNoSecrets(texts, [createHash('sha256').update(credential).digest('hex'), credential]);
    armsRan.admin.add(backend);
    return out;
  }));

  parityTest('the members administration reads: listLocalWriters pages by UUID with any $1::uuid cursor spelling, never a hash', {
    methods: ['listLocalWriters', 'readLocalWriterRow', 'listActiveSourceConfigs', 'insertLocalWriterRow', 'revokeLocalWriterRow'],
    timeout: 180_000,
  }, async (engine, backend) => withSeededBrain(engine, backend, async () => {
    const out: Record<string, unknown> = {};
    const list = async (before: string | null, limit: number) => {
      try {
        const rows = await engine.listLocalWriters({ before, limit });
        return { rows: rows.map(row => listed(row as never)), text: JSON.stringify(rows) };
      } catch (e) {
        return { refused: /invalid input syntax for type uuid/.test((e as Error).message), text: (e as Error).message };
      }
    };
    const cases: Array<[string, string | null, number]> = [
      ['all', null, 10], ['first two', null, 2], ['limit zero', null, 0],
      ['canonical', IDS[0], 2], ['upper case', IDS[0].toUpperCase(), 2],
      ['braces, no hyphens', `{${IDS[0].replace(/-/g, '').toUpperCase()}}`, 2],
      ['hyphen after every four', IDS[0].replace(/-/g, '').replace(/(.{4})(?!$)/g, '$1-'), 2],
      ['below every id', '00000000-0000-4000-8000-000000000000', 2],
      ['not a uuid', 'nope', 2], ['too short', IDS[0].slice(0, -1), 2], ['empty', '', 2],
    ];
    const texts: string[] = [];
    for (const [name, before, limit] of cases) {
      const { text, ...result } = await list(before, limit);
      texts.push(text);
      out[name] = result;
    }
    // The two members the register swaps read: the active sources (archived ones excluded) and one grant by id.
    out.activeSources = (await engine.listActiveSourceConfigs()).map(row => row.id).sort();
    const row = await engine.readLocalWriterRow(WRITERS[1].id);
    out.readRow = row && { lane: row.lane, grant_ceiling: row.grant_ceiling, revoked: row.revoked_at !== null };

    const ids = (name: string) => (out[name] as { rows: Array<{ id: string }> }).rows.map(r => r.id);
    expect(ids('all')).toEqual(IDS);
    expect((out.all as { rows: Array<{ revoked_at: unknown }> }).rows.map(r => r.revoked_at)).toEqual(['set', null, null, null]);
    expect(ids('first two')).toEqual(IDS.slice(0, 2));
    expect(ids('limit zero')).toEqual([]);
    for (const name of ['canonical', 'upper case', 'braces, no hyphens', 'hyphen after every four']) expect(ids(name)).toEqual(IDS.slice(1, 3));
    expect(ids('below every id')).toEqual([]);
    for (const name of ['not a uuid', 'too short', 'empty']) expect(out[name]).toEqual({ refused: true });
    expect(out.activeSources).toEqual(['default', 'work']);
    expect(out.readRow).toEqual({ lane: 'stdio', grant_ceiling: GRANT, revoked: false });
    expectNoSecrets(texts);
    armsRan.member.add(backend);
    return out;
  }));
});
