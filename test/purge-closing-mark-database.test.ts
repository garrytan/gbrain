/**
 * The database keeps the mark that closes a source after a restore.
 *
 * 1. Protects: an older gbrain on the same database syncs folder rules and deletes every 'invalid' coverage row of a source, or deletes and
 *    inserts it again. Its statements succeed and change the folder-rule part only; the mark stays, and a warning names the source and the
 *    command that opens it. `gbrain config` cannot remove what keeps a source closed. A database role that may not read the mark still
 *    learns that the source is closed and exports nothing made from it, and one on a brain that was never restored works on. An upgrade from before the table leaves no moment without the mark.
 * 2. Fails when: a statement of an older version, a config command, a stopped upgrade or a role without rights opens a source, or when a
 *    source that should go, or a brain that was never closed, is held up by the mark.
 * 3. PGLite, and PostgreSQL when DATABASE_URL is set (test/postgres-unit-arms.txt); roles and warnings exist on PostgreSQL only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { hiddenCli, hiddenReport, openCli } from '../src/commands/beliefs-hidden.ts';
import { runExport } from '../src/commands/export.ts';
import { runReservedConfigKey } from '../src/commands/config/reserved-keys.ts';
import { coverageRows } from '../src/core/access/policy.ts';
import { closeAfterReplay, HIDDEN_MARKS, readClosed, readClosedSources } from '../src/core/belief/closed-sources.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runMigrations } from '../src/core/migrate.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { openCopyableBrain, type CopyableBrain } from './helpers/copyable-brain.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-closing-mark-'));
const env = { GBRAIN_HOME: join(root, 'home'), OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
const AT = '2026-01-01T00:00:00.000Z', PAGE = 'notes/lake-example', DETAIL = { problems: [{ line: 3, message: 'not a rule' }], file: '.gbrain/access.yml', commit: null };
/** Three statements of gbrain 0.60.882.0, src/core/access/policy.ts: clearPolicyInvalid, and the two of markPolicyInvalid. */
const OLD_DELETE = `DELETE FROM access_pending_coverage WHERE source_id = $1 AND reason = 'invalid'`;
const OLD_INSERT = `INSERT INTO access_pending_coverage (source_id, prefix, reason, detail) VALUES ($1, $2, 'invalid', $3::text::jsonb)`;
const close = (engine: BrainEngine, source: string, run: string = randomUUID()) => closeAfterReplay(engine, run, { [source]: { at: AT, backup: AT, purges: {} } });
const marksOf = async (engine: BrainEngine, source: string) => (await readClosed(engine, source))[0]?.text;
const refused = async (engine: BrainEngine, sourceId: string) => (await dispatchToolCall(engine, 'get_page', { slug: PAGE }, { remote: true, sourceId })).isError === true;
const openAt = (engine: BrainEngine, source: string) => openCli(engine, source, { interactive: () => true, print: () => {}, ask: async () => 'open' });

afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const kind of testBackends()) {
  describe(`the database keeps the mark of a closed source (${kind})`, () => {
    let brain: CopyableBrain, engine: BrainEngine;
    const addSource = async (id: string) => {
      await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [id]);
      await importFromContent(engine, PAGE, '---\ntype: note\ntitle: Lake\n---\n# Lake\n\nSwims on Fridays.\n', { noEmbed: true, sourceId: id });
    };
    beforeAll(() => withEnv(env, async () => { brain = await openCopyableBrain(kind, root); engine = brain.engine; }), 180_000);
    afterAll(() => withEnv(env, () => brain?.close()), 60_000);

    test('what an older version runs on the folder rules succeeds and leaves the mark', () => withEnv(env, async () => {
      await addSource('alder');
      await close(engine, 'alder');
      const marks = await marksOf(engine, 'alder'), rows = () => coverageRows(engine, 'alder').then(all => all.map(r => [r.prefix, r.detail]));
      const same = async () => expect({ marks: await marksOf(engine, 'alder'), refused: await refused(engine, 'alder') }).toEqual({ marks, refused: true });
      expect(marks).toContain(AT);
      await engine.executeRaw(OLD_DELETE, ['alder']);
      await same();
      expect(await rows()).toEqual([]);
      // A policy file that does not validate, for the whole source and for one folder.
      await engine.transaction(async tx => {
        await tx.executeRaw(OLD_DELETE, ['alder']);
        for (const prefix of ['', 'drafts/']) await tx.executeRaw(OLD_INSERT, ['alder', prefix, JSON.stringify(DETAIL)]);
      });
      await same();
      expect(await rows()).toEqual([['', DETAIL], ['drafts/', DETAIL]]);
      for (const detail of [null, JSON.stringify(DETAIL), '{"purge_replay": {}}', '5']) {
        await engine.executeRaw(`UPDATE access_pending_coverage SET detail = $2::text::jsonb WHERE source_id = $1 AND prefix = ''`, ['alder', detail]);
        await same();
      }
      await engine.executeRaw(OLD_DELETE, ['alder']);
      await same();
      expect(await rows()).toEqual([]);
      // A second restore adds its mark, and the owner opens the source.
      await close(engine, 'alder', 'second');
      expect(Object.keys(JSON.parse((await marksOf(engine, 'alder'))!))).toHaveLength(2);
      expect((await openAt(engine, 'alder')).opened).toEqual(['alder']);
      expect({ closed: await readClosedSources(engine), refused: await refused(engine, 'alder'), left: await engine.executeRaw(`SELECT prefix FROM access_pending_coverage WHERE source_id = 'alder' UNION ALL SELECT key FROM config WHERE key LIKE 'purge_replay.%'`) }).toEqual({ closed: [], refused: false, left: [] });
      // From here on the folder rules work as before.
      await engine.executeRaw(OLD_INSERT, ['alder', '', JSON.stringify(DETAIL)]);
      expect(await rows()).toEqual([['', DETAIL]]);
      await engine.executeRaw(OLD_DELETE, ['alder']);
      expect({ rows: await rows(), refused: await refused(engine, 'alder') }).toEqual({ rows: [], refused: false });
    }), 120_000);

    test('opening leaves a folder rule that is not valid in force', () => withEnv(env, async () => {
      await addSource('birch');
      await close(engine, 'birch');
      await engine.executeRaw(OLD_INSERT, ['birch', '', JSON.stringify(DETAIL)]);
      await openAt(engine, 'birch');
      expect({ closed: await readClosedSources(engine), rows: (await coverageRows(engine, 'birch')).map(r => r.detail), refused: await refused(engine, 'birch') }).toEqual({ closed: [], rows: [DETAIL], refused: true });
    }));

    test('a closed source can be removed, and one with the same name is open', () => withEnv(env, async () => {
      await addSource('cedar');
      await close(engine, 'cedar');
      expect(await readClosedSources(engine)).toEqual(['cedar']);
      await removeSource(engine, { id: 'cedar', yes: true, confirmDestructive: true });
      expect({ closed: await readClosedSources(engine), left: await engine.executeRaw(`SELECT id FROM sources WHERE id = 'cedar' UNION ALL SELECT prefix FROM access_pending_coverage WHERE source_id = 'cedar' UNION ALL SELECT key FROM config WHERE key LIKE 'purge_replay.%'`) }).toEqual({ closed: [], left: [] });
      await addSource('cedar');
      expect(await refused(engine, 'cedar')).toBe(false);
    }));

    test('gbrain config changes nothing that keeps a source closed', () => withEnv(env, async () => {
      const said: string[] = [], log = console.error, exit = process.exitCode;
      console.error = (...words) => { said.push(words.join(' ')); };
      try {
        for (const args of [['unset', 'access.restrictions_present'], ['set', 'access.restrictions_present', '0', '--force'], ['unset', 'purge_replay.closed.default'], ['unset', 'purge_replay.mark.a', '--json'], ['set', 'purge_replay.closed.default', '1', '--force'],
          ['unset', '--pattern', 'purge_replay.'], ['unset', '--pattern', 'purge'], ['unset', '--pattern', 'access.'], ['unset', '--pattern', '']]) {
          process.exitCode = 0;
          said.length = 0;
          expect({ args, handled: await runReservedConfigKey(args), failed: process.exitCode !== 0 }).toEqual({ args, handled: true, failed: true });
        }
      } finally { console.error = log; process.exitCode = exit ?? 0; }
      expect(await runReservedConfigKey(['set', 'purge_window', '1'])).toBe(false);
    }));

    test('marks that say something else than gbrain writes can be listed and opened', () => withEnv(env, async () => {
      await addSource('elm');
      for (const purge of ['{"withheld": [null]}', '{"withheld_takes": [5]}', '{"withheld_takes": [null]}', '{"open_pages": [{"id": "x"}]}', '{"withheld_pages": [7]}', '{"linked": [["a"]]}', '5', '[]']) {
        await closeAfterReplay(engine, 'odd', { elm: { at: AT, purges: { p: JSON.parse(purge) } } });
        const shown = (await hiddenReport(engine, 'elm')).undecided.map(i => i.kind);
        expect({ purge, shown, opened: (await openAt(engine, 'elm')).opened }).toEqual({ purge, shown: purge === '[]' ? [] : ['unknown'], opened: ['elm'] });
      }
    }), 120_000);

    test('an upgrade that stops right after the table was made leaves the source closed', () => withEnv(env, async () => {
      const copy = await brain.copy();
      engine = brain.engine;
      await copy.executeRaw('DROP TABLE access_pending_coverage');
      await copy.setConfig('version', '282');
      await close(copy, 'default', 'early');
      expect(await readClosedSources(copy)).toEqual(['default']);
      let made = false;
      const stopping = (of: BrainEngine, inside = false): BrainEngine => new Proxy(of, { get: (target, name) => {
        const member = Reflect.get(target, name);
        if (typeof member !== 'function') return member;
        if (name === 'transaction') return async (run: (tx: BrainEngine) => Promise<unknown>) => {
          if (made && !inside) throw new Error('stopped here');
          let here = false;
          const result = await target.transaction(tx => run(stopping(new Proxy(tx, { get: (t, n) => {
            const m = Reflect.get(t, n);
            if (n === 'runMigration') return (version: number, sql: string) => { here ||= sql.includes('CREATE TABLE IF NOT EXISTS access_pending_coverage'); return t.runMigration(version, sql); };
            return typeof m === 'function' ? m.bind(t) : m;
          } }), true)));
          made ||= here;
          return result;
        };
        return (...args: unknown[]) => { if (made && !inside) throw new Error('stopped here'); return member.apply(target, args); };
      } });
      await expect(runMigrations(stopping(copy))).rejects.toThrow('stopped here');
      expect({ made, there: (await copy.executeRaw<{ t: string | null }>("SELECT to_regclass('access_pending_coverage')::text AS t"))[0]!.t }).toEqual({ made: true, there: 'access_pending_coverage' });
      expect({ closed: await readClosedSources(copy), marked: (await marksOf(copy, 'default'))?.includes('early') }).toEqual({ closed: ['default'], marked: true });
      await runMigrations(copy);
      await copy.executeRaw(OLD_DELETE, ['default']);
      expect({ closed: await readClosedSources(copy), waiting: await copy.executeRaw("SELECT key FROM config WHERE key LIKE 'purge_replay.mark.%'") }).toEqual({ closed: ['default'], waiting: [] });
      await openAt(copy, 'default');
      expect(await readClosedSources(copy)).toEqual([]);
    }), 240_000);

    test('without the trigger, as on an older schema, a source closes and opens the same way', () => withEnv(env, async () => {
      const copy = await brain.copy();
      engine = brain.engine;
      await copy.executeRaw('DROP TRIGGER access_pending_coverage_keep_closing_marks ON access_pending_coverage');
      await close(copy, 'default');
      expect(await readClosedSources(copy)).toEqual(['default']);
      await openAt(copy, 'default');
      expect({ closed: await readClosedSources(copy), left: await copy.executeRaw("SELECT key FROM config WHERE key LIKE 'purge_replay.%'") }).toEqual({ closed: [], left: [] });
    }), 240_000);

    if (kind === 'postgres') {
      assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
      test('the warning names the source and the command', () => withEnv(env, async () => {
        const copy = await brain.copy(), notices: string[] = [];
        engine = brain.engine;
        await close(copy, 'default');
        const [{ db }] = await copy.executeRaw<{ db: string }>('SELECT current_database() AS db') as [{ db: string }], url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${db}`;
        const older = postgres(url.href, { max: 1, prepare: false, onnotice: n => { notices.push(`${n.severity}: ${n.message}`); } });
        try { await older.unsafe(OLD_DELETE, ['default']); } finally { await older.end(); }
        expect(notices).toEqual(['WARNING: Source default stays closed after a restore. Its owner opens it with a current version of gbrain: gbrain beliefs open']);
        await openAt(copy, 'default');
      }), 240_000);

      test('a database role that may not read the mark knows a closed source, and works on in a brain that was never closed', () => withEnv(env, async () => {
        const copy = await brain.copy(), role = `closed_scoped_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
        engine = copy;
        for (const id of ['fir', 'gum']) await addSource(id);
        engine = brain.engine;
        const pageIn = async (id: string) => (await copy.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [id, PAGE]))[0]!.id;
        await recordDerivationInputs(copy, { table: 'pages', id: await pageIn('gum'), sourceId: 'gum' }, [{ table: 'pages', id: await pageIn('fir') }]);
        await importFromContent(copy, 'notes/unrelated', '# Unrelated\n\nA page of its own.\n', { noEmbed: true, sourceId: 'gum' });
        const [{ db }] = await copy.executeRaw<{ db: string }>('SELECT current_database() AS db') as [{ db: string }], url = new URL(process.env.DATABASE_URL!);
        Object.assign(url, { pathname: `/${db}`, username: role, password: 'scoped' });
        await copy.executeRaw(`CREATE ROLE ${role} LOGIN PASSWORD 'scoped' NOSUPERUSER NOBYPASSRLS`);
        const scoped = new PostgresEngine();
        try {
          await copy.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
          await copy.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
          for (const { t } of await copy.executeRaw<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE schemaname='public'")) {
            if (/^access_(policy_state|rules|pending_coverage)$/.test(t)) await copy.executeRaw(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
            else await copy.executeRaw(`CREATE POLICY ${role}_open ON "${t}" FOR ALL TO ${role} USING (true) WITH CHECK (true)`);
          }
          await scoped.connect({ database_url: url.href, poolSize: 2 });
          const made = async () => (await runExport(scoped, ['--dir', join(root, randomUUID()), '--source', 'gum']))!.made_from_closed_sources ?? 0;
          expect(await made()).toBe(0);
          await close(copy, 'fir');
          expect(await made()).toBe(1);
          // Without a policy on a table that says what stands on a page, nothing tells which page to leave out.
          for (const table of ['facts', 'takes', 'timeline_entries', 'slug_rename_history']) {
            await copy.executeRaw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
            await copy.executeRaw(`DROP POLICY ${role}_open ON ${table}`);
            expect({ table, made: await made() }).toEqual({ table, made: 2 });
            await copy.executeRaw(`CREATE POLICY ${role}_open ON ${table} FOR ALL TO ${role} USING (true) WITH CHECK (true)`);
          }
          // A policy that leaves out some edges or renames tells as little.
          for (const table of ['derivation_inputs', 'slug_rename_history']) {
            await copy.executeRaw(`ALTER POLICY ${role}_open ON ${table} USING (source_id <> 'gum')`);
            expect({ table, made: await made() }).toEqual({ table, made: 2 });
            await copy.executeRaw(`ALTER POLICY ${role}_open ON ${table} USING (true)`);
          }
          expect(await made()).toBe(1);
          await openAt(copy, 'fir');
          for (const rights of ['no policy', 'no grant']) {
            if (rights === 'no grant') await copy.executeRaw(`REVOKE ALL ON access_pending_coverage FROM ${role}`);
            expect({ rights, closed: await readClosedSources(scoped) }).toEqual({ rights, closed: [] });
            await close(copy, 'default');
            expect({ rights, closed: await readClosedSources(scoped) }).toEqual({ rights, closed: ['default'] });
            expect((await hiddenCli(scoped)).text).toContain(HIDDEN_MARKS);
            await expect(openAt(scoped, 'default')).rejects.toMatchObject({ code: 'permission_denied', suggestion: HIDDEN_MARKS });
            await scoped.executeRaw(OLD_DELETE, ['default']).catch(() => undefined);
            expect(await readClosedSources(copy)).toEqual(['default']);
            await openAt(copy, 'default');
          }
        } finally {
          await scoped.disconnect();
          await copy.executeRaw(`DROP OWNED BY ${role}`);
          await copy.executeRaw(`DROP ROLE ${role}`);
        }
      }), 240_000);
    }
  });
}
