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
const armsRan = new Set<string>();
afterAll(() => {
  if (process.env.GBRAIN_TEST_REQUIRE_ALL_ENGINES === '1') expect([...armsRan].sort()).toEqual(['pglite', 'postgres', 'rust']);
});

/** As text "BBBB…" sorts before "aaaa…" and "9999…" before both; as UUIDs the order is 9 < a < b < c. */
const WRITERS = [
  { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', lane: 'cli' },
  { id: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB', lane: 'stdio' },
  { id: '99999999-9999-4999-8999-999999999999', lane: 'cli' },
  { id: 'Cccccccc-cccc-4ccc-8ccc-cccccccccccc', lane: 'stdio' },
] as const;
const HASH = (i: number) => `secret-credential-hash-${i}`;
const GRANT = { sourceIds: ['work'], operations: null, scopes: ['read'], slugPrefixes: null };

/** A listed row with its timestamps reduced to set/null, so the arms compare; it fails on a field the list must not carry. */
function listed(row: Record<string, unknown>) {
  expect(Object.keys(row).sort()).toEqual(['created_at', 'grant_ceiling', 'id', 'lane', 'revoked_at']);
  const { created_at: created, revoked_at: revoked, ...rest } = row;
  return { ...rest, created_at: created instanceof Date || typeof created === 'string' ? 'set' : created,
    revoked_at: revoked === null ? null : revoked instanceof Date || typeof revoked === 'string' ? 'set' : revoked };
}

describe('engine parity: local writer list and register through writer administration', () => {
  parityTest('list pages writers by UUID order with revoked rows and no credential hash; register keeps one grant per lane', {
    methods: ['listLocalWriters', 'insertLocalWriterRow', 'revokeLocalWriterRow', 'readLocalWriterRow', 'listActiveSourceConfigs'],
    timeout: 180_000,
  }, async (engine, backend) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-local-writer-admin-')));
    try {
      return await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        mkdirSync(join(home, '.gbrain'), { recursive: true });
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', embedding_disabled: true }));
        await createSource(engine, backend, 'work');
        await createSource(engine, backend, 'old');
        await archiveSource(engine, backend, 'old');
        for (const [i, w] of WRITERS.entries()) {
          expect(await engine.insertLocalWriterRow({ id: w.id, lane: w.lane, credentialHash: HASH(i), grant: GRANT })).toBe(true);
        }
        expect(await engine.revokeLocalWriterRow(WRITERS[3].id)).toBe(true);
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

        // Administration with a page boundary at 2: the cursor is the last id of the page.
        const page1 = await runPersistenceAdministration(engine, 'local_writer_list', { limit: 2 }) as { writers: Record<string, unknown>[]; next: string | null };
        const page2 = await runPersistenceAdministration(engine, 'local_writer_list', { limit: 2, before: page1.next! }) as typeof page1;
        texts.push(JSON.stringify(page1), JSON.stringify(page2));
        out.page1 = { writers: page1.writers.map(listed), next: page1.next };
        out.page2 = { writers: page2.writers.map(listed), next: page2.next };
        // The CLI prints the same document as text and with --json; the cursor round-trips through --before.
        const text = await cli(['list', '--limit', '1']);
        const json = await cli(['list', '--limit', '1', '--json']);
        const after = await cli(['list', '--limit', '3', '--before', (json.stdout as { next: string }).next, '--json']);
        const page = (doc: unknown) => { const d = doc as { writers: Record<string, unknown>[]; next: string | null }; return { writers: d.writers.map(listed), next: d.next }; };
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
        // The member last, so on a base without it the administration steps above still ran on every arm.
        const registered = await engine.listLocalWriters({ before: null, limit: 10 });
        texts.push(JSON.stringify(registered));
        out.registeredIn = registered.some(row => row.id === first.id);
        const member = registered.filter(row => row.id !== first.id);
        out.member = member.map(row => listed(row as never));

        // What every engine must do, so equal arms cannot all be wrong together.
        const ids = ['cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          '99999999-9999-4999-8999-999999999999'];
        expect(member.map(row => row.id)).toEqual(ids);
        expect((out.member as Array<{ revoked_at: unknown }>).map(row => row.revoked_at)).toEqual(['set', null, null, null]);
        expect([page1.writers.map(row => row.id), page1.next, page2.writers.map(row => row.id), page2.next]).toEqual([ids.slice(0, 2), ids[1], ids.slice(2), null]);
        expect((json.stdout as { next: string }).next).toBe(ids[0]);
        expect(text.stdout).toEqual(json.stdout);
        expect((after.stdout as { writers: Array<{ id: string }> }).writers.map(row => row.id)).toEqual(ids.slice(1));
        expect(out.register).toMatchObject({ first: { registered: true, lane: 'cli', replaced: false }, again: { registered: true, id: 'same' },
          regrant: { refused: 'writer_regrant_required' } });
        expect((out.register as Record<string, { refused: unknown; suggestion?: string }>).archived.suggestion).toContain('old is not an active source');
        expect((out.register as Record<string, { refused: unknown; suggestion?: string }>).unknown.suggestion).toContain('nope-source is not an active source');
        expect(out.registeredIn).toBe(true);
        // The privacy pin: no output names a credential hash, the inserted ones or the registered writer's.
        const files = readdirSync(join(home, '.gbrain'), { recursive: true }).map(String).filter(f => f.endsWith('.cli.json'));
        expect(files.length).toBe(1);
        const credential = (JSON.parse(readFileSync(join(home, '.gbrain', files[0]), 'utf8')) as { credential: string }).credential;
        const secrets = [...WRITERS.map((_, i) => HASH(i)), createHash('sha256').update(credential).digest('hex'), credential];
        for (const t of texts) {
          expect(t).not.toContain('credential_hash');
          for (const secret of secrets) expect(t).not.toContain(secret);
        }
        armsRan.add(backend);
        return out;
      });
    } finally {
      await disposePersistenceConsumer(engine);
      rmSync(home, { recursive: true, force: true });
    }
  });
});
