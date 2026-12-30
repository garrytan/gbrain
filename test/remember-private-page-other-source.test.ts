/**
 * 1. Protects: a fact about somebody whose page is private and in another source is saved private when the caller set no
 *    visibility, and the answer tells a caller who reads that page why and what to do instead. Somebody who can't read the
 *    page gets the same answer as for a name without a page. `gbrain repair visibility --class other-source` lists facts
 *    saved open that way before and closes exactly the ones a preview showed.
 * 2. Fails when: `remember` looks only in the source it saves to, overrides a visibility the caller asked for, names a
 *    private page to somebody who can't read it, or the repair lists facts about open pages or runs without a preview.
 * 3. Existing coverage: test/remember-pageless-entity-gst2446.test.ts and test/remember-strict-held-gst2492.test.ts pin
 *    names without a page anywhere; test/repair-private-fact-cell.test.ts pins how one row is made private.
 * 4. Real seams: the remember operation as the local CLI and as a remote caller, a managed Git checkout, the repair
 *    command, on PGLite and Postgres (DATABASE_URL).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Notice } from '../src/core/agent-output.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { resolveRepairScope, type RepairKind } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const ALICE = 'people/alice-example', BOB = 'people/bob-example', CAROL = 'people/carol-example', DANA = 'people/dana-example', ERIN = 'people/erin-example';
const NOTICE = 'private_page_elsewhere';

/** A second source `journal` with a private page about Alice (once called people/alice-old), an open one about Bob, and a private source `mine` with an unmarked page about Carol. */
async function otherSources(engine: BrainEngine): Promise<void> {
  for (const [id, config] of [['journal', {}], ['mine', { private_to: 'owner' }]] as const)
    await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb)', [id, JSON.stringify(config)]);
  const page = (sourceId: string, slug: string, frontmatter = {}) => engine.putPage(slug, { type: 'person', title: slug, compiled_truth: 'Notes.', frontmatter }, { sourceId });
  await page('journal', ALICE, { visibility: 'private' });
  await page('journal', BOB);
  await page('mine', CAROL);
  await page('journal', ERIN, { visibility: 'private' });
  await page('default', ERIN);
  await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('journal', 'people/alice-old', $1)`, [ALICE]);
}

async function save(ctx: OperationContext, fact: string, entity: string, more: Record<string, unknown> = {}) {
  const notices: Notice[] = [];
  const reply = await operationsByName.remember!.handler({ ...ctx, emitNotice: n => { if (n) notices.push(n); } }, { request_id: randomUUID(), provenance: 'chat 2026-12-28', fact, entity, ...more }) as Record<string, any>;
  const [stored] = await ctx.engine.executeRaw<{ visibility: string }>('SELECT visibility FROM facts WHERE id=$1', [Number(reply.id)]);
  return { reply, stored: stored?.visibility, why: notices.filter(n => n.code === NOTICE).map(n => n.why) };
}

async function remoteSave(engine: BrainEngine, fact: string, entity: string, allowedSources: string[]) {
  const id = `agent-${engine.kind}-${allowedSources.join('-')}`;
  await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope, source_id, federated_read) VALUES ($1, $1, 'read write', 'default', $2::text[]) ON CONFLICT (client_id) DO NOTHING`, [id, allowedSources]);
  const auth = { token: 't', clientId: id, principal: { kind: 'oauth_client', id }, scopes: ['read', 'write'], sourceId: 'default', allowedSources };
  const out = await dispatchToolCall(engine, 'remember', { provenance: 'chat 2026-12-28', fact, entity }, { remote: true, transport: 'http', sourceId: 'default', auth } as never);
  const text = out.content.map(part => (part as { text?: string }).text ?? '');
  if (out.isError) throw new Error(text.join('\n'));
  const reply = JSON.parse(text[0]!) as Record<string, unknown>;
  const [stored] = await engine.executeRaw<{ visibility: string }>('SELECT visibility FROM facts WHERE id=$1', [Number(reply.id)]);
  return { reply, stored: stored!.visibility, text: text.join('\n') };
}

const repair = async (engine: BrainEngine, opts: { apply?: boolean; expect?: string; driftClass?: string } = {}) => (await repairRunner(engine, { apply: opts.apply === true, logger: { info() {}, warn() {}, error() {} } }))
  .run('visibility' as RepairKind, await resolveRepairScope(engine, 'default'), { explicit: true, sourceFlag: 'default', expect: opts.expect, driftClass: opts.driftClass }) as Promise<Record<string, any>>;

for (const backend of testBackends()) describe(`[${backend}] a fact about somebody whose private page is in another source`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const plain = async (run: (engine: BrainEngine, ctx: OperationContext) => Promise<void>) => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      await otherSources(engine);
      await run(engine, { engine, config: { engine: engine.kind, embedding_disabled: true } as never, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } });
    } finally { await disposePersistenceConsumer(engine); await close(); }
  };

  test('is saved private with the reason, unless the caller says otherwise', () => plain(async (engine, ctx) => {
    const alice = await save(ctx, 'Alice Example sold her boat.', ALICE);
    expect(alice.stored).toBe('private');
    expect(alice.reply.visibility).toBe('private');
    expect(alice.why).toEqual([expect.stringMatching(/people\/alice-example in source journal, is private.*source_id "journal".*visibility "world"/)]);
    expect(await save(ctx, 'Alice Example moved to the coast.', 'people/alice-old')).toMatchObject({ stored: 'private', why: [expect.stringContaining('source journal')] });
    expect(await save(ctx, 'Alice Example likes chess.', 'alice-example')).toMatchObject({ stored: 'private', why: [expect.stringContaining('source journal')] });
    expect(await save(ctx, 'Carol Example has a new job.', CAROL)).toMatchObject({ stored: 'private', why: [expect.stringContaining('source mine')] });
    expect(await save(ctx, 'Alice Example gives a talk in May.', ALICE, { visibility: 'world' })).toMatchObject({ stored: 'world', why: [] });
    for (const [fact, entity] of [['Bob Example plays tennis.', BOB], ['Dana Example plays golf.', DANA], ['Erin Example plays piano.', ERIN]] as const)
      expect(await save(ctx, fact, entity)).toMatchObject({ stored: 'world', why: [] });
    // An archived source is read by nobody, so its pages decide nothing.
    await engine.executeRaw("UPDATE sources SET archived=true WHERE id='mine'");
    expect(await save(ctx, 'Carol Example sings.', CAROL)).toMatchObject({ stored: 'world', why: [] });
  }), 240_000);

  test('is saved private too when only some people may read the page, and older open ones are listed', () => plain(async (engine, ctx) => {
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('mail', 'mail', '{"owner_only":true}')`);
    const page = (sourceId: string, slug: string, frontmatter = {}) => engine.putPage(slug, { type: 'person', title: slug, compiled_truth: 'Notes.', frontmatter }, { sourceId });
    await page('journal', 'people/some-readers', { readable_by: ['bob-example'] });
    await page('journal', 'people/made-from-it', { derived_from: ['people/some-readers'] });
    await page('journal', 'closed/by-folder');
    await page('mail', 'people/of-the-owner');
    await proposeRevision(engine, 'journal', [{ id: 'closed', prefix: 'closed/', readable_by: ['member:bob-example'] }], { origin: 'cli', store: 'database' });
    const limited = ['closed/by-folder', 'people/made-from-it', 'people/of-the-owner', 'people/some-readers'];
    const saved: Record<string, unknown> = {};
    for (const slug of [...limited, BOB]) saved[slug] = (await save(ctx, `A new thing about ${slug}.`, slug)).stored;
    expect(saved).toEqual({ ...Object.fromEntries(limited.map(slug => [slug, 'private'])), [BOB]: 'world' });
    for (const slug of [...limited, BOB]) await save(ctx, `Said openly about ${slug}.`, slug, { visibility: 'world' });
    expect((await repair(engine, { driftClass: 'other-source' })).listing.map((entry: { detail: string }) => entry.detail.replace(/\d+/, 'N')).sort())
      .toEqual(limited.map(slug => `fact N about ${slug} visibility world -> private (remotely readable now)`));
    // The name as it was given finds a page whose slug has a sign that a fact's name can't keep.
    await page('journal', 'people/gina_example', { visibility: 'private' });
    expect(await save(ctx, 'Gina Example moved.', 'people/gina_example')).toMatchObject({ stored: 'private', why: [expect.stringContaining('people/gina_example in source journal')] });
  }), 240_000);

  test('says nothing about the page to a caller who cannot read it', () => plain(async engine => {
    const shape = ({ reply, stored }: { reply: Record<string, unknown>; stored: string }) => ({ stored, keys: Object.keys(reply).sort(), status: reply.status, visibility: reply.visibility });
    const nobody = await remoteSave(engine, 'Dana Example plays golf.', DANA, ['default', 'journal']);
    expect(nobody.stored).toBe('world');
    for (const [fact, sources] of [['Alice Example sold her boat.', ['default']], ['Alice Example moved to the coast.', ['default', 'journal']]] as const) {
      const saved = await remoteSave(engine, fact, ALICE, [...sources]);
      expect(shape(saved)).toEqual(shape(nobody));
      expect(saved.text).not.toMatch(/journal|private_page_elsewhere/);
    }
    // A key the owner gave his private source reads Carol's page there, so it is told.
    expect((await remoteSave(engine, 'Carol Example has a new job.', CAROL, ['default'])).stored).toBe('world');
    const told = await remoteSave(engine, 'Carol Example moved house.', CAROL, ['default', 'mine']);
    expect(told.stored).toBe('private');
    expect(told.text).toContain('in source mine, is private');
  }), 240_000);

  test('stays findable for the owner and private in the files of a Git source, and older open ones are closed on request', () => managedBrain(async ({ engine, ctx, root }) => {
    const old = 'Alice Example lost her job.', meant = 'Alice Example gives a talk in May.', bob = 'Bob Example plays tennis.';
    for (const [fact, entity] of [[old, ALICE], [meant, ALICE], [bob, BOB]] as const) await save(ctx, fact, entity, { visibility: 'world' });
    expect(await save(ctx, 'Alice Example sold her boat.', ALICE)).toMatchObject({ stored: 'private' });
    await settleManagedGitEffects(engine);
    const line = (claim: string) => readFileSync(join(root, 'memory/unattributed.md'), 'utf8').split('\n').find(text => text.includes(claim)) ?? '';
    expect({ now: line('sold her boat'), before: line(old) }).toEqual({ now: expect.stringContaining('| private |'), before: expect.stringContaining('| world |') });
    const found = await operationsByName.recall!.handler(ctx, { entity: ALICE });
    expect(JSON.stringify(found)).toContain('sold her boat');

    expect(JSON.stringify((await repair(engine)).listing ?? [])).not.toContain('about');
    const preview = await repair(engine, { driftClass: 'other-source' });
    expect(preview.listing.map((entry: { class: string; detail: string }) => [entry.class, entry.detail.replace(/\d+/, 'N')]))
      .toEqual(Array(2).fill(['other-source', `fact N about ${ALICE} visibility world -> private (remotely readable now)`]));
    await expect(repair(engine, { driftClass: 'other-source', apply: true })).rejects.toThrow(/only the set a preview printed/);
    await repair(engine, { driftClass: 'other-source', apply: true, expect: preview.preview_hash });
    await settleManagedGitEffects(engine);
    expect(await engine.executeRaw(`SELECT fact, visibility FROM facts WHERE expired_at IS NULL AND source_id='default' ORDER BY fact`)).toEqual([
      { fact: meant, visibility: 'private' }, { fact: old, visibility: 'private' }, { fact: 'Alice Example sold her boat.', visibility: 'private' }, { fact: bob, visibility: 'world' }]);
    expect({ old: line(old), bob: line(bob) }).toEqual({ old: expect.stringContaining('| private |'), bob: expect.stringContaining('| world |') });
    expect((await repair(engine, { driftClass: 'other-source' })).listing ?? []).toEqual([]);
  }, { databaseUrl, setup: async ({ engine, root }) => {
    writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']);
    await otherSources(engine);
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
  } }), 300_000);
});
