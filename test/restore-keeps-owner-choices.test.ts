/**
 * What the owner decided about a source holds after `gbrain backup restore`, on both engines, for a save that comes in
 * over MCP (remote: true).
 *
 * 1. A read-only mirror stays read-only: a save leaves the reconnected checkout alone, so the next pull still succeeds.
 * 2. A source whose files are canonical in Git (`canonical: git`) stays so: a save writes the files that setting allows.
 * 3. A source opted out of shared skills stays opted out.
 * 4. A source without these settings gains none, and every setting that is not kept is named with the restore's list.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { quarantineRestoredExecution } from '../src/core/backup/quarantine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { writerAdminState } from '../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { sharedSkillSourcePolicy } from '../src/core/shared-skills/setup-source-policy.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { createConnectorFixture } from './helpers/connector-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const PAGE = '---\ntype: note\ntitle: Deploy\n---\n\nRun the deploy script on Mondays.\n';
const SOURCES: Record<string, Record<string, unknown>> = {
  'docs-mirror': { federated: true, mirror_read_only: true, pull_strategy: 'ff-only' },
  'team-repo': { federated: true, canonical: 'git', slug_root_mode: 'git-root' },
  'own-skills': { federated: true, shared_skills: false },
  'guest-notes': { federated: true, guest: true, trust_ceiling: 'agent_written' },
  'plain-notes': { federated: true, last_sync_note: 'gbrain wrote this', include: ['notes/**'] },
};
/** The sources connected to a new clone. */
const FOLDERS = ['docs-mirror', 'team-repo', 'plain-notes'];

const { engines, env, setup, teardown } = createConnectorFixture();
interface Restored { engine: BrainEngine; reconnect: string[]; folder: (id: string) => string; auth: Record<string, AuthInfo> }
const brains: Restored[] = [];
let dir: string;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Runs the restore's own database step on a brain of the lost computer, then connects every source to a new clone. */
async function restore(engine: BrainEngine, at: string): Promise<Restored> {
  const folder = (id: string) => join(at, id);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  for (const [id, config] of Object.entries(SOURCES)) {
    await engine.executeRaw('INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::text::jsonb)', [id, `/srv/old-computer/${id}`, JSON.stringify(config)]);
  }
  const sources = (await engine.listAllSources()).map(s => ({ id: s.id, local_path: s.local_path, managed_relative_path: null }));
  const { reconnect } = await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
    return quarantineRestoredExecution(tx, { sources, originalRoot: '/srv/old-computer/home', root: join(at, 'home'), managedPaths: [], restoreId: 'restore-example' });
  });
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  await registerLocalWriter(engine, 'cli');
  for (const id of FOLDERS) {
    mkdirSync(join(folder(id), 'guides'), { recursive: true });
    writeFileSync(join(folder(id), 'guides', 'deploy.md'), PAGE);
    git(folder(id), 'init', '-q', '-b', 'main'); git(folder(id), 'config', 'user.name', 'Example'); git(folder(id), 'config', 'user.email', 'example@example.invalid');
    git(folder(id), 'add', '-A'); git(folder(id), 'commit', '-qm', 'start');
    await runPersistenceAdministration(engine, 'writer_claim', { source_id: id, path: folder(id), admin_intent: 'writer_claim', expected_state: await writerAdminState(engine) });
  }
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const auth: Restored['auth'] = {};
  for (const id of FOLDERS) {
    const { token } = await mintLegacyToken(engine, { name: `agent-of-${id}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [id] });
    auth[id] = await provider.verifyAccessToken(token) as unknown as AuthInfo;
  }
  return { engine, reconnect, folder, auth };
}

beforeAll(async () => {
  await setup();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-owner-choices-')));
  await withEnv(env, async () => { for (const [i, engine] of engines.entries()) brains.push(await restore(engine, join(dir, String(i)))); });
  expect(brains.length).toBe(testBackends().length);
}, 240_000);
afterAll(async () => { await teardown(); rmSync(dir, { recursive: true, force: true }); });

const each = (run: (brain: Restored) => Promise<void>) => withEnv(env, async () => {
  for (const brain of brains) { try { await run(brain); } finally { await disposePersistenceConsumer(brain.engine); } }
});
async function save({ engine, auth }: Restored, sourceId: string, slug: string, content: string): Promise<Record<string, any>> {
  const answer = await dispatchToolCall(engine, 'put_page', { slug, content, source_id: sourceId }, { remote: true, transport: 'http', sourceId, auth: auth[sourceId]!, takesHoldersAllowList: ['world'] });
  const text = answer.content.map(c => c.text).join('');
  expect({ slug, refused: answer.isError ? text : undefined }).toEqual({ slug, refused: undefined });
  return JSON.parse(text);
}
const changed = (brain: Restored, id: string) => git(brain.folder(id), 'status', '--short', '-uall').trim();
const config = async (engine: BrainEngine, id: string) => (await engine.listAllSources()).find(s => s.id === id)!.config;
const note = (extra = '') => `---\ntype: note\ntitle: Plan\n${extra}---\n\nWritten by an agent on the new computer.\n`;

test('a read-only mirror: a save leaves its checkout alone', () => each(async brain => {
  expect(await save(brain, 'docs-mirror', 'guides/plan', note())).toMatchObject({ state: 'committed', persistence: { mode: 'database' }, write_through: { skipped: 'mirror_read_only' } });
  expect(changed(brain, 'docs-mirror')).toBe('');
}), 120_000);

test('a source that is canonical in Git: a save writes only the files it allows', () => each(async brain => {
  await save(brain, 'team-repo', 'guides/open-plan', note());
  await save(brain, 'team-repo', 'guides/private-plan', note('visibility: private\n'));
  expect(git(brain.folder('team-repo'), 'ls-files').trim().split('\n')).toEqual(['guides/deploy.md', 'guides/open-plan.md']);
  expect(changed(brain, 'team-repo')).toBe('');
}), 120_000);

test('control: a source without these settings gets the file as before', () => each(async brain => {
  await save(brain, 'plain-notes', 'guides/plan', note());
  expect(readFileSync(join(brain.folder('plain-notes'), 'guides', 'plan.md'), 'utf8')).toContain('on the new computer');
}), 120_000);

test('a source opted out of shared skills: the migration preserves its files', () => each(async ({ engine }) => {
  expect(await sharedSkillSourcePolicy(engine, 'own-skills')).toMatchObject({ mode: 'preserve_files', reason: expect.stringContaining('source_shared_skills_disabled') });
}));

test('each choice is kept as it was, no source gains one, and automatic sync stays off', () => each(async ({ engine }) => {
  for (const [id, { last_sync_note: _note, include: _include, ...kept }] of Object.entries(SOURCES)) {
    expect({ id, ...await config(engine, id) }).toMatchObject({ id, ...kept, restore_detached: 'restore-example', syncEnabled: false });
  }
  for (const choice of ['mirror_read_only', 'canonical', 'shared_skills', 'guest', 'trust_ceiling', 'include', 'last_sync_note']) expect(await config(engine, 'plain-notes')).not.toHaveProperty(choice);
}));

test('a setting that is not kept is named, with the command that turns automatic sync on', () => each(async ({ reconnect }) => {
  const line = (id: string) => reconnect.find(l => l.startsWith(`Source ${id}:`))!;
  expect(line('plain-notes')).toContain('Settings that were not restored: include;');
  expect(line('plain-notes')).toContain('gbrain sources set-sync plain-notes on');
  expect(line('docs-mirror')).not.toContain('Settings that were not restored');
}));
