/**
 * A skills source through a backup restore (#13602).
 *
 * 1. Protects: after a restore and `gbrain skills personal-source --enable`, a write that names no source goes to
 *    `default`, and a --source-guard connection may write. The same command, or an upgrade, repairs a brain restored with
 *    v0.60.882.0, and doctor names what is still missing. A note that brain saved among the skills stays readable by the
 *    owner alone and can be saved again elsewhere. An older restore also dropped owner_only; it comes back too.
 * 2. Fails when: a restore drops the kind of a skills source, `--enable` or an upgrade leaves it missing, doctor counts
 *    a skill as a note, or a repair turns a source that never held skills into a skills source.
 * 3. Real seams: the CLI in child processes over a real archive (PGLite), and the restore step with the enable command on
 *    PGLite and Postgres; readers are tokens verified by the serve --http verifier, dispatched with remote: true.
 *
 * The case of a restored brain is adapted from the report by @DaCal90 in #13602.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { quarantineRestoredExecution } from '../src/core/backup/quarantine.ts';
import { putBackSkillsSettings } from '../src/core/backup/restored-sources.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { drainProjections } from '../src/core/page-state/projections.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { resolveImplicitDefaultSourceId, sourceGuardBlocksWrite } from '../src/core/source-resolver.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { checkSharedSkillsSources } from '../src/commands/doctor/checks/shared-skills.ts';
import { provisionSkillSource } from '../src/commands/skill-brain-bridge.ts';
import { enablePersonalSource } from '../src/commands/skill-follow.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const SKILLS = 'personal-skills', NOTE = 'notes/alice-example', CANARY = 'canary-planning-note';
const RIGHT = { kind: 'personal_skills', owner_only: true, implicit: null, guard_refuses: false };
const WRONG = { kind: null, owner_only: true, implicit: SKILLS, guard_refuses: true };
let temporary: string;
beforeAll(() => { temporary = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-restored-skills-'))); });
afterAll(() => { rmSync(temporary, { recursive: true, force: true }); });

/** A PGLite brain that no process holds, opened for one step. */
async function withBrain<T>(home: string, fn: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
  try { return await withEnv({ HOME: home, GBRAIN_HOME: home }, () => fn(engine)); } finally { await engine.disconnect(); }
}

async function routing(engine: BrainEngine) {
  const source = (await engine.listAllSources()).find(s => s.id === SKILLS)!;
  expect(source.local_path).toBeTruthy();
  return { kind: source.config.kind ?? null, owner_only: source.config.owner_only, implicit: await resolveImplicitDefaultSourceId(engine), guard_refuses: await sourceGuardBlocksWrite(engine, 'seed_default') };
}

/** What v0.60.882.0 left behind: the restore kept owner_only and dropped the kind, and nothing put it back. */
const asRestoredBy882 = (engine: BrainEngine) => engine.executeRaw("UPDATE sources SET config = config - 'kind' WHERE config->>'kind' IN ('personal_skills','shared_skills')");

/** The callers that read NOTE in the skills source over MCP. */
async function readers(engine: BrainEngine): Promise<string[]> {
  __resetPrivateVisibilityCacheForTests();
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const members = ['owner-example', 'bob-example'];
  for (const id of members) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
  await setOwner(engine, members[0]!);
  const read: string[] = [];
  for (const member of members) {
    const minted = await mintLegacyToken(engine, { name: `${member}-${crypto.randomUUID()}`, scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default', SKILLS] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
    const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
    const call = async (tool: string, args: Record<string, unknown>) => (await dispatchToolCall(engine, tool, args, { remote: true, transport: 'http', auth, sourceId: SKILLS, takesHoldersAllowList: ['world'] })).content.map(c => c.text).join('');
    const page = await call('get_page', { slug: NOTE, source_id: SKILLS });
    const found = await call('search', { query: CANARY, source_id: SKILLS });
    const listed = await call('list_pages', { source_id: SKILLS });
    const sees = [page.includes(CANARY), found.includes(NOTE), listed.includes(NOTE)];
    expect(new Set(sees).size).toBe(1);
    if (sees[0]) read.push(member); else expect(page).toContain('page_not_found');
  }
  return read;
}

for (const backend of testBackends()) {
  describe(`personal skills enabled again on a restored brain (${backend})`, () => {
    let engine: BrainEngine, close: () => Promise<void>, home: string;
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL! : undefined));
      home = join(temporary, backend); mkdirSync(home);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"kind":"personal_skills","owner_only":true}'::jsonb)`, [SKILLS]);
      await restoreStep('restore-1');
    }, 240_000);
    async function restoreStep(restoreId: string): Promise<void> {
      const rows = await engine.executeRaw<{ id: string; local_path: string | null }>('SELECT id, local_path FROM sources ORDER BY id');
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
        await quarantineRestoredExecution(tx, { sources: rows.map(r => ({ ...r, managed_relative_path: null })), originalRoot: '/old', root: '/new', managedPaths: [], restoreId });
      });
    }
    afterAll(async () => { await close?.(); });
    /** The coordinator refuses direct writes to a managed brain; the cases below prepare rows themselves. */
    const unmanaged = () => engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    const enable = (source?: string) => enablePersonalSource({ engine, yes: true, source, env: { ...process.env, GBRAIN_HOME: home, DATABASE_URL: undefined } });

    test('a new restore keeps the kind', async () => {
      await enable();
      expect(await routing(engine)).toEqual(RIGHT);
    }, 120_000);

    test('a brain restored with v0.60.882.0 is repaired, also after a second restore', async () => {
      await asRestoredBy882(engine);
      expect(await routing(engine)).toEqual(WRONG);
      await enable();
      expect(await routing(engine)).toEqual(RIGHT);

      await asRestoredBy882(engine);
      const [row] = await engine.executeRaw<{ config: unknown }>('SELECT config FROM sources WHERE id=$1', [SKILLS]);
      await engine.setConfig('restore.restore-2.detached_execution', JSON.stringify({ sources: [{ id: SKILLS, local_path: null, config: row!.config }] }));
      await engine.executeRaw(`UPDATE sources SET config = config || '{"restore_detached":"restore-2"}'::jsonb WHERE id=$1`, [SKILLS]);
      await enable();
      expect(await routing(engine)).toEqual(RIGHT);
    }, 120_000);

    test('an owner-only source that never held skills does not become a skills source', async () => {
      await unmanaged();
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('journal', 'journal', '{"kind":"imessage"}'::jsonb)`);
      await restoreStep('restore-3');
      await enable('journal');
      expect((await engine.listAllSources()).find(s => s.id === 'journal')!.config).toMatchObject({ owner_only: true });
      expect((await engine.listAllSources()).find(s => s.id === 'journal')!.config.kind).toBeUndefined();
    }, 120_000);

    test('a team skills source gets its kind back the same way', async () => {
      await unmanaged();
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('team-skills', 'team-skills', '{"kind":"shared_skills","owner_only":false}'::jsonb)`);
      await restoreStep('restore-4');
      const kind = async () => (await engine.listAllSources()).find(s => s.id === 'team-skills')!.config.kind;
      expect(await kind()).toBe('shared_skills');
      await asRestoredBy882(engine);
      await engine.setConfig('sources.default', 'default');
      expect(await resolveImplicitDefaultSourceId(engine)).toBe('default');
      await engine.unsetConfig('sources.default');
      await provisionSkillSource(engine, { engine, remote: false, sourceId: 'default', dryRun: false, config: { engine: backend }, logger: { info() {}, warn() {}, error() {} } }, { sourceId: 'team-skills', ownerOnly: false, env: { ...process.env, GBRAIN_HOME: home } });
      expect(await kind()).toBe('shared_skills');
    }, 120_000);

    test('a note saved among the skills is read by the owner alone, before and after the repair', async () => {
      await unmanaged();
      await engine.putPage(NOTE, { type: 'note', title: 'Alice Example', compiled_truth: `Planning notes ${CANARY}.`, timeline: '' }, { sourceId: SKILLS });
      while ((await drainProjections(engine, { limit: 100 })).rebuilt > 0);
      expect(await readers(engine)).toEqual(['owner-example']);
      await asRestoredBy882(engine);
      expect(await readers(engine)).toEqual(['owner-example']);
    }, 120_000);

    const configs = async () => Object.fromEntries((await engine.listAllSources()).map(s => [s.id, s.config]));

    test('an upgrade puts both kinds back; doctor names what is missing, counts the note but no skill, and moves nothing', async () => {
      await unmanaged();
      await engine.putPage('skills/example-skill/skill', { type: 'note', title: 'Example skill', compiled_truth: 'A bundle file.', timeline: '' }, { sourceId: SKILLS });
      const state = () => engine.executeRaw('SELECT source_id, slug, deleted_at, updated_at FROM pages ORDER BY source_id, slug');
      const before = await state(), counted = [{ source_id: SKILLS, pages: 1 }];
      await asRestoredBy882(engine);
      const missing = await checkSharedSkillsSources(engine);
      expect(missing).toMatchObject({ status: 'warn', details: { missing_settings: [SKILLS, 'team-skills'], holding_pages: counted }, fix: { argv: ['gbrain', 'doctor', '--fix', '--only', 'shared_skills_sources'] } });
      expect((await putBackSkillsSettings(engine)).sort()).toEqual([SKILLS, 'team-skills']);
      expect(await putBackSkillsSettings(engine)).toEqual([]);
      expect(await configs()).toMatchObject({ [SKILLS]: { kind: 'personal_skills', owner_only: true }, 'team-skills': { kind: 'shared_skills' } });
      expect((await configs()).journal!.kind).toBeUndefined();

      const holding = await checkSharedSkillsSources(engine);
      expect(holding).toMatchObject({ status: 'warn', details: { missing_settings: [], holding_pages: counted } });
      expect(holding!.message).toContain(`gbrain list --source ${SKILLS}`);
      expect(await state()).toEqual(before);
    }, 120_000);

    test('doctor --fix puts them back whatever sources.default says, and past a damaged restore record', async () => {
      await asRestoredBy882(engine);
      await engine.setConfig('sources.default', SKILLS);
      await engine.executeRaw(`UPDATE sources SET config = config || '{"shared_skills":false}'::jsonb WHERE id='journal'`);
      await engine.setConfig('restore.damaged.detached_execution', '{"sources":"not a list"}');
      await engine.executeRaw(`UPDATE sources SET config = config || '{"restore_detached":"damaged"}'::jsonb WHERE id='journal'`);
      expect(await checkSharedSkillsSources(engine)).toMatchObject({ details: { missing_settings: [SKILLS, 'team-skills'] } });
      expect(await checkSharedSkillsSources(engine, { fix: true })).toMatchObject({ details: { opted_out: ['journal'], put_back: [SKILLS, 'team-skills'], missing_settings: [] } });
      expect(await configs()).toMatchObject({ [SKILLS]: { kind: 'personal_skills' }, 'team-skills': { kind: 'shared_skills' } });
      await engine.unsetConfig('sources.default');
    }, 120_000);

    test('a restore older than v0.60.882.0 also dropped owner_only: every repair puts it back, with pages in the source', async () => {
      const older = () => engine.executeRaw("UPDATE sources SET config = config - 'kind' - 'owner_only' WHERE id=$1", [SKILLS]);
      const repairs = [() => putBackSkillsSettings(engine), () => checkSharedSkillsSources(engine, { fix: true }),
        () => provisionSkillSource(engine, { engine, remote: false, sourceId: 'default', dryRun: false, config: { engine: backend }, logger: { info() {}, warn() {}, error() {} } }, { sourceId: SKILLS, ownerOnly: true, env: { ...process.env, GBRAIN_HOME: home } })];
      for (const repair of repairs) {
        await unmanaged();
        await older();
        await repair();
        expect((await configs())[SKILLS]).toMatchObject({ kind: 'personal_skills', owner_only: true });
        expect(await readers(engine)).toEqual(['owner-example']);
      }
      await older();
      await engine.updateSourceConfig(SKILLS, { owner_only: false });
      await putBackSkillsSettings(engine);
      expect((await configs())[SKILLS]).toMatchObject({ kind: 'personal_skills', owner_only: false });
    }, 120_000);
  });
}

describe('through the CLI', () => {
  async function cli(home: string, args: string[], input?: string): Promise<string> {
    const { DATABASE_URL: _d, GBRAIN_DATABASE_URL: _g, GBRAIN_SOURCE: _s, ...env } = process.env;
    const child = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], { cwd: home, env: { ...env, HOME: home, GBRAIN_HOME: home }, stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`gbrain ${args.join(' ')} exited ${code}: ${out}${err}`);
    return out;
  }
  const note = `---\ntype: note\ntitle: Alice Example\n---\n\nPlanning notes ${CANARY}.\n`;
  const pages = (home: string) => withBrain(home, e => e.executeRaw<{ source_id: string; slug: string }>("SELECT source_id, slug FROM pages WHERE slug LIKE 'notes/%' AND deleted_at IS NULL ORDER BY source_id, slug"));

  test('a restored brain saves notes in default; one restored with v0.60.882.0 does so after --enable, and its note can be saved again', async () => {
    const home = join(temporary, 'original'), into = join(temporary, 'restored'), archive = join(temporary, 'brain.gbrain-backup');
    const enable = (at: string) => cli(at, ['skills', 'personal-source', '--enable', '--yes', '--json']);
    mkdirSync(home);
    await cli(home, ['init', '--pglite', '--no-embedding']);
    await enable(home);
    await cli(home, ['backup', 'create', '--output', archive, '--json']);
    await cli(home, ['backup', 'restore', archive, '--into', into, '--json']);
    // A restore revokes the archived local writers; the first write on the restored brain registers this one.
    await withBrain(into, engine => registerLocalWriter(engine, 'cli'));
    await enable(into);
    expect(await withBrain(into, routing)).toEqual(RIGHT);

    await withBrain(into, asRestoredBy882);
    await cli(into, ['put', NOTE], note);
    expect(await pages(into)).toEqual([{ source_id: SKILLS, slug: NOTE }]);
    await enable(into);
    expect(await withBrain(into, routing)).toEqual(RIGHT);

    expect(await cli(into, ['list', '--source', SKILLS])).toContain(NOTE);
    const saved = await cli(into, ['get', NOTE, '--source', SKILLS]);
    await cli(into, ['put', NOTE, '--source', 'default'], saved);
    await cli(into, ['delete', NOTE, '--source', SKILLS, '--force']);
    await cli(into, ['put', 'notes/bob-example'], note);
    expect(await pages(into)).toEqual([{ source_id: 'default', slug: NOTE }, { source_id: 'default', slug: 'notes/bob-example' }]);
    expect(await cli(into, ['get', NOTE])).toContain(CANARY);

    await withBrain(into, asRestoredBy882);
    await cli(into, ['config', 'set', 'sources.default', 'default']);
    await cli(into, ['put', 'notes/carol-example'], note);
    expect(await pages(into)).toContainEqual({ source_id: 'default', slug: 'notes/carol-example' });
    await cli(into, ['config', 'unset', 'sources.default']);
    // A repair of another check, a preview and another priority leave these settings alone (Capy's review of #13710).
    const kindOf = async () => (await withBrain(into, routing)).kind;
    for (const args of [['--only', 'backup_coverage'], ['--only', 'shared_skills_sources', '--dry-run'], ['--priority', 'p0']]) {
      await cli(into, ['doctor', '--fix', ...args, '--json']).catch(() => {});
      expect({ args, kind: await kindOf() }).toEqual({ args, kind: null });
    }
    await cli(into, ['doctor', '--fix', '--only', 'shared_skills_sources', '--json']);
    expect(await withBrain(into, routing)).toEqual(RIGHT);
    await withBrain(into, asRestoredBy882);
    // The restore pauses background jobs until its owner has reviewed the brain; the migrations wait for one.
    rmSync(join(into, '.gbrain', 'autopilot-paused'));
    await cli(into, ['post-upgrade', '--no-autopilot-install']);
    expect(await withBrain(into, routing)).toEqual(RIGHT);
  }, 300_000);
});
