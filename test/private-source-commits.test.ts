/**
 * A private source (`sources.config.private_to`, src/core/access/private-source.ts, #295631): on a git-canonical source
 * whose repository is one person's, a page marked private is committed like any other. Without the setting everything
 * stays as it was: private pages are database-only and never reach Git. The setting changes no read: a shared connection
 * gets no private page from a private source either.
 * PGLite, and with DATABASE_URL also Postgres.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSourcesCanonical } from '../src/commands/sources-canonical.ts';
import { runSources } from '../src/commands/sources.ts';
import { configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import type { ChronicleJudge } from '../src/core/chronicle/extract-events.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { privateSourceOwner } from '../src/core/access/private-source.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { isSourceFederated } from '../src/core/sources-load.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { applyApprovedConversion, applyGitConversion, conversionApproval, planGitConversion } from '../src/core/persistence/git-conversion.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { completeBaselineSweep, googleConfig, json, options, withGoogleAccount } from './helpers/connector-fixture.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { callWithToken, mintMemberToken } from './helpers/token-caller.ts';
import { withEnv } from './helpers/with-env.ts';

const op = (name: string) => operations.find(candidate => candidate.name === name)!;
const page = (title: string, body: string, extra = '') => `---\ntype: note\ntitle: ${title}\n${extra}---\n\n${body}\n`;
const patch = (engine: BrainEngine, config: Record<string, unknown>) => engine.updateSourceConfig('default', config);
const put = (ctx: OperationContext, slug: string, content: string, expectedRevision?: string) =>
  op('put_page').handler(ctx, { slug, content, request_id: randomUUID(), wait_ms: 30_000, ...(expectedRevision ? { expected_revision: expectedRevision } : {}) }) as Promise<Record<string, any>>;
const head = (root: string) => git(root, 'rev-parse', 'HEAD').trim();
const atHead = (root: string, slug: string) => { try { return git(root, 'show', `HEAD:${slug}.md`); } catch { return null; } };
const row = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ live: boolean; reason: string | null; source_path: string | null; visibility: string | null }>(
  "SELECT deleted_at IS NULL AS live, database_only_reason AS reason, source_path, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id='default' AND slug=$1", [slug]))[0] ?? null;
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, 'README.md'), 'notes\n'); durableGitRepo(root, ['README.md']); };
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };

async function cli(run: () => Promise<unknown>): Promise<{ out: string; verdict: number | null }> {
  const out: string[] = [];
  _resetCliExitVerdictForTests();
  const spy = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { out.push(parts.map(String).join(' ')); });
  try { await run(); } finally { spy.mockRestore(); }
  const verdict = currentExitCode() || null;
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
  return { out: out.join('\n'), verdict };
}

const CALENDAR = { ...googleConfig, g_services: 'calendar' };
const at = Date.parse('2026-10-20T17:00:00Z');
const calendarFetch = withGoogleAccount(async (url: string) => {
  if (url.includes('/settings/sendAs')) return json({ sendAs: [] });
  if (url.includes('/calendar/')) return json({ nextSyncToken: 'calendar-private-source', items: [{ id: 'private-event', summary: 'Alice example private planning', status: 'confirmed', visibility: 'private',
    start: { dateTime: new Date(at).toISOString() }, end: { dateTime: new Date(at + 3_600_000).toISOString() } }] });
  throw new Error('Unexpected external fixture route');
});

for (const backend of testBackends()) describe(`[${backend}] a private source commits private pages`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  for (const remote of [false, true]) test(`a git-canonical private source commits new and edited private pages (remote=${remote}); a sync keeps them`, () => managedBrain(async ({ engine, ctx, root }) => {
    await patch(engine, { canonical: 'git', private_to: 'owner' });
    // The owner's agent over MCP (`remote`), or the command line.
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('owner-example')");
    await setOwner(engine, 'owner-example');
    const token = await mintMemberToken(engine, 'owner', 'owner-example', ['default']);
    const save = (slug: string, content: string, revision?: string) => remote
      ? callWithToken(engine, token, 'put_page', { slug, content, request_id: randomUUID(), wait_ms: 30_000, ...(revision ? { expected_revision: revision } : {}) }).then(({ body }) => body)
      : put(ctx, slug, content, revision);
    const cases: Array<[string, string]> = [
      ['notes/secret', page('Secret', 'The first private text.', 'visibility: private\n')],
      ['notes/aliased', page('Aliased', 'Private by its label.', 'access: private\n')],
      ['notes/from-secret', page('From secret', 'Made from a private page.', 'derived_from: notes/secret\n')],
    ];
    for (const [slug, content] of cases) {
      expect(await save(slug, content)).toMatchObject({ state: 'committed' });
      expect(await row(engine, slug)).toMatchObject({ live: true, reason: null, source_path: `${slug}.md` });
      expect(atHead(root, slug)).toBe(readFileSync(join(root, `${slug}.md`), 'utf8'));
    }
    const secret = (await engine.readPageSnapshot('notes/secret', { sourceId: 'default' }))!;
    expect(await save('notes/secret', page('Secret', 'The second private text.', 'visibility: private\n'), secret.revision)).toMatchObject({ state: 'committed' });
    expect(atHead(root, 'notes/secret')).toContain('The second private text.');
    await settleManagedGitEffects(engine);
    await performManagedSync(engine, { ...OPTS, full: true });
    expect(await row(engine, 'notes/secret')).toEqual({ live: true, reason: null, source_path: 'notes/secret.md', visibility: 'private' });
    expect(git(root, 'status', '--porcelain').trim()).toBe('');
  }, { databaseUrl, setup }), 120_000);

  test('an edit made in the repository reaches a private page, and a page that turns private keeps its file', () => managedBrain(async ({ engine, ctx, root }) => {
    await patch(engine, { canonical: 'git', private_to: 'owner' });
    const first = await put(ctx, 'notes/turning', page('Turning', 'Open first.'));
    expect(await put(ctx, 'notes/turning', page('Turning', 'Private now.', 'visibility: private\n'), first.revision)).toMatchObject({ state: 'committed' });
    expect(atHead(root, 'notes/turning')).toContain('Private now.');
    await performManagedSync(engine, OPTS);
    writeFileSync(join(root, 'notes/turning.md'), atHead(root, 'notes/turning')!.replace('Private now.', 'Edited in the repository.'));
    git(root, 'commit', '-qam', 'edit by hand');
    await performManagedSync(engine, OPTS);
    expect((await engine.readPageSnapshot('notes/turning', { sourceId: 'default' }))!.page.compiled_truth).toContain('Edited in the repository.');
    expect(await row(engine, 'notes/turning')).toMatchObject({ live: true, reason: null, source_path: 'notes/turning.md', visibility: 'private' });
  }, { databaseUrl, setup }), 120_000);

  test('private pages saved before the setting get their files from the canonical conversion, nothing is lost', () => managedBrain(async ({ engine, ctx, root }) => {
    await patch(engine, { canonical: 'git' });
    const first = await put(ctx, 'notes/turned', page('Turned', 'Open first.'));
    await put(ctx, 'notes/turned', page('Turned', 'Private since.', 'visibility: private\n'), first.revision);
    await put(ctx, 'notes/new', page('New', 'Always private.', 'visibility: private\n'));
    expect([atHead(root, 'notes/turned'), atHead(root, 'notes/new')]).toEqual([null, null]);
    await settleManagedGitEffects(engine);
    await performManagedSync(engine, OPTS);
    const before = [await engine.readPageSnapshot('notes/turned', { sourceId: 'default' }), await engine.readPageSnapshot('notes/new', { sourceId: 'default' })];
    await patch(engine, { private_to: 'owner' });
    const preview = JSON.parse((await cli(() => runSourcesCanonical(engine, ['default', '--to', 'git', '--dry-run', '--json']))).out);
    expect(preview).toMatchObject({ adopt: { count: 2 }, declared: { count: 0 }, discard: { count: 0 } });
    const applied = await cli(() => runSourcesCanonical(engine, ['default', '--to', 'git', '--apply', '--expect', preview.preview_hash, '--json']));
    expect({ verdict: applied.verdict, status: JSON.parse(applied.out).status }).toEqual({ verdict: null, status: 'converted' });
    expect(atHead(root, 'notes/turned')).toContain('Private since.');
    expect(atHead(root, 'notes/new')).toContain('Always private.');
    for (const [i, slug] of ['notes/turned', 'notes/new'].entries()) {
      expect(await row(engine, slug)).toEqual({ live: true, reason: null, source_path: `${slug}.md`, visibility: 'private' });
      const after = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect({ id: after.page.id, body: after.page.compiled_truth }).toEqual({ id: before[i]!.page.id, body: before[i]!.page.compiled_truth });
    }
    await performManagedSync(engine, { ...OPTS, full: true });
    expect(await row(engine, 'notes/new')).toMatchObject({ live: true, visibility: 'private', source_path: 'notes/new.md' });
  }, { databaseUrl, setup }), 180_000);

  test('switched off while a conversion runs, no private page reaches Git', () => managedBrain(async ({ engine, ctx, root }) => {
    await patch(engine, { canonical: 'git' });
    await put(ctx, 'notes/secret', page('Secret', 'The marigold plan.', 'visibility: private\n'));
    await settleManagedGitEffects(engine);
    await performManagedSync(engine, OPTS);
    const { preview: before } = await planGitConversion(engine, 'default');
    await patch(engine, { private_to: 'owner' });
    const { preview } = await planGitConversion(engine, 'default');
    expect([before.adopt.count, preview.adopt.count]).toEqual([0, 1]);
    const base = head(root);
    installFaultHook(async point => { if (point === 'conversion:adopt_group') await patch(engine, { private_to: null }); });
    try { await expect(applyGitConversion(engine, 'default', preview.preview_hash, { noEmbed: true, noExtract: true })).rejects.toMatchObject({ code: 'preview_changed' }); }
    finally { installFaultHook(undefined); }
    expect({ head: head(root), file: existsSync(join(root, 'notes/secret.md')), row: await row(engine, 'notes/secret') })
      .toEqual({ head: base, file: false, row: { live: true, reason: 'private', source_path: null, visibility: 'private' } });
    // The preview names whose source it was: an approval for the owner does not carry over to someone else.
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('alice-example')");
    await patch(engine, { private_to: 'owner' });
    const approval = conversionApproval(await planGitConversion(engine, 'default'));
    await patch(engine, { private_to: 'alice-example' });
    await expect(applyGitConversion(engine, 'default', preview.preview_hash, { noEmbed: true, noExtract: true })).rejects.toMatchObject({ code: 'preview_changed' });
    await expect(applyApprovedConversion(engine, 'default', approval, { noEmbed: true, noExtract: true })).rejects.toMatchObject({ code: 'source_changed' });
    expect(head(root)).toBe(base);
  }, { databaseUrl, setup }), 120_000);

  test('a conversion that stopped after its commit is finished by the next one; a turned page gets its own path back', () => managedBrain(async ({ engine, ctx, root }) => {
    await patch(engine, { canonical: 'git' });
    const first = await put(ctx, 'notes/turned', page('Turned', 'Open first.'));
    await put(ctx, 'notes/turned', page('Turned', 'Private since.', 'visibility: private\n'), first.revision);
    await settleManagedGitEffects(engine);
    await performManagedSync(engine, OPTS);
    const stamp = async () => (await engine.executeRaw("SELECT database_only_reason AS reason, source_path, withheld_source_path AS withheld FROM pages WHERE source_id='default' AND slug='notes/turned'"))[0];
    expect(await stamp()).toEqual({ reason: 'private', source_path: null, withheld: 'notes/turned.md' });
    await patch(engine, { private_to: 'owner' });
    const { preview } = await planGitConversion(engine, 'default');
    await applyGitConversion(engine, 'default', preview.preview_hash, { noEmbed: true, noExtract: true });
    expect(await stamp()).toEqual({ reason: null, source_path: 'notes/turned.md', withheld: null });
    // As a process that died between the group's commit and its database transaction leaves the row.
    await engine.executeRaw("UPDATE pages SET database_only_reason='private', withheld_source_path=source_path, source_path=NULL WHERE source_id='default' AND slug='notes/turned'");
    const again = (await planGitConversion(engine, 'default')).preview;
    expect(again).toMatchObject({ adopt: { count: 0 }, discard: { count: 0 } });
    await applyGitConversion(engine, 'default', again.preview_hash, { noEmbed: true, noExtract: true });
    expect(await stamp()).toEqual({ reason: null, source_path: 'notes/turned.md', withheld: null });
    expect(atHead(root, 'notes/turned')).toContain('Private since.');
    // Saved while the source was not private for a moment, after the next run made its plan: the page keeps its stamp and its
    // text, and the preview after that writes its file again.
    await engine.executeRaw("UPDATE pages SET database_only_reason='private', withheld_source_path=source_path, source_path=NULL WHERE source_id='default' AND slug='notes/turned'");
    const third = (await planGitConversion(engine, 'default')).preview;
    installFaultHook(async (point, detail) => {
      if (point !== 'conversion:adopt_group' || detail.round !== 0) return;
      await patch(engine, { private_to: null });
      const now = (await engine.readPageSnapshot('notes/turned', { sourceId: 'default' }))!;
      expect(await put(ctx, 'notes/turned', page('Turned', 'Saved in between.', 'visibility: private\n'), now.revision)).toMatchObject({ state: 'committed' });
      await patch(engine, { private_to: 'owner' });
    });
    try { await applyGitConversion(engine, 'default', third.preview_hash, { noEmbed: true, noExtract: true }).catch(() => null); }
    finally { installFaultHook(undefined); }
    expect(await stamp()).toEqual({ reason: 'private', source_path: null, withheld: 'notes/turned.md' });
    const last = (await planGitConversion(engine, 'default')).preview;
    expect(last).toMatchObject({ adopt: { count: 1 }, git_wins: { count: 0 }, discard: { count: 0 } });
    await applyGitConversion(engine, 'default', last.preview_hash, { noEmbed: true, noExtract: true });
    expect([atHead(root, 'notes/turned'), (await row(engine, 'notes/turned'))!.live]).toEqual([expect.stringContaining('Saved in between.'), true]);
  }, { databaseUrl, setup }), 180_000);

  test('a private calendar entry is committed in a private source', () => withEnv({ CONNECTOR_TEST_TOKEN: 'synthetic-local-fixture' }, () => managedBrain(async ({ engine, root }) => {
    const run = () => runGoogleSync(engine, 'default', parseGoogleSourceConfig(CALENDAR, root), options, calendarFetch);
    await completeBaselineSweep(engine, 'default', run);
    await run();
    const rows = await engine.executeRaw<{ slug: string; source_path: string | null; visibility: string | null }>(
      "SELECT slug, source_path, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id='default' AND slug LIKE 'calendar/%' AND deleted_at IS NULL");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ visibility: 'private' });
    expect(git(root, 'log', '-p', '--all', '--format=%s')).toContain('Alice example private planning');
  }, { databaseUrl, setup: async brain => { setup(brain); await patch(brain.engine, { ...CALENDAR, canonical: 'git', private_to: 'owner' }); } })), 120_000);

  test('without the setting, with an empty one, or switched off again, a private page stays out of Git', () => managedBrain(async ({ engine, ctx, root }) => {
    await patch(engine, { canonical: 'git' });
    for (const [i, config] of [{}, { owner_only: true }, { private_to: '' }, { private_to: true }, { private_to: null }].entries()) {
      await patch(engine, { owner_only: null, private_to: null, ...config });
      const before = head(root);
      expect(await put(ctx, `notes/kept-${i}`, page('Kept', 'Private.', 'visibility: private\n'))).toMatchObject({ state: 'committed' });
      expect({ config, head: head(root), file: existsSync(join(root, `notes/kept-${i}.md`)), row: await row(engine, `notes/kept-${i}`) })
        .toMatchObject({ config, head: before, file: false, row: { live: true, reason: 'private', source_path: null } });
    }
    await patch(engine, { owner_only: null, private_to: 'owner' });
    const filed = await put(ctx, 'notes/filed', page('Filed', 'Private one.', 'visibility: private\n'));
    expect(atHead(root, 'notes/filed')).toContain('Private one.');
    await patch(engine, { private_to: null });
    expect(await put(ctx, 'notes/filed', page('Filed', 'Private two.', 'visibility: private\n'), filed.revision)).toMatchObject({ state: 'committed' });
    expect(atHead(root, 'notes/filed')).toBeNull();
    expect(await row(engine, 'notes/filed')).toMatchObject({ live: true, reason: 'private', visibility: 'private' });
  }, { databaseUrl, setup }), 120_000);

  test('a shared connection reads no private page of a private source, by name or by search', () => managedBrain(async ({ engine, ctx }) => {
    await patch(engine, { canonical: 'git', private_to: 'owner' });
    await put(ctx, 'notes/secret', page('Secret', 'The marigold plan.', 'visibility: private\n'));
    await put(ctx, 'notes/open', page('Open', 'The marigold garden.'));
    const shared = { ...ctx, remote: true };
    const read = (slug: string) => (op('get_page').handler(shared, { slug }) as Promise<Record<string, any>>).then(result => result.slug ?? result.error, error => error.code);
    expect([await read('notes/open'), await read('notes/secret')]).toEqual(['notes/open', 'page_not_found']);
    const found = await op('search').handler(shared, { query: 'marigold' }) as Array<{ slug: string }>;
    expect(found.map(hit => hit.slug)).toEqual(['notes/open']);
  }, { databaseUrl, setup }), 120_000);

  test('a snippet made from a private page is committed in the private source; it and an event stay private', () => managedBrain(async ({ engine, ctx, root }) => {
    await patch(engine, { canonical: 'git', private_to: 'owner' });
    const today = new Date().toISOString().slice(0, 10);
    const text = 'Alice Example and Bob Example went through the launch plan and agreed on the next steps. '.repeat(20);
    await put(ctx, 'meetings/private-sync', `---\ntype: meeting\ntitle: Private sync\ndate: ${today}\nvisibility: private\n---\n\n${text}\n`);
    const origin = (await engine.getPage('meetings/private-sync', { sourceId: 'default' }))!;
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
    try {
      const chat = async (): Promise<ChatResult> => ({ text: JSON.stringify([{ title: 'Ship small changes', atom_type: 'insight', body: 'Alice Example ships small changes.' }]), blocks: [], stopReason: 'end',
        usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' });
      expect(await runPhaseExtractAtoms(engine, { sourceId: 'default', _transcripts: [], _pages: [{ slug: origin.slug, content: origin.compiled_truth, contentHash: origin.content_hash! }], _chat: chat }))
        .toMatchObject({ status: 'ok', details: { atoms_extracted: 1 } });
    } finally { resetGateway(); }
    await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second', decided_at=now()-interval '1 hour' WHERE state='pending'");
    const judge = (async () => ({ events: [{ when: today, who: ['people/alice-example'], what: 'Alice agreed to ship the beta', kind: 'commitment' }] })) as unknown as ChronicleJudge;
    expect((await runPhaseChronicle(engine, { judge })).details).toMatchObject({ events_written: 1 });
    await settleManagedGitEffects(engine);
    const made = await engine.executeRaw<{ slug: string; type: string; source_id: string; reason: string | null }>("SELECT slug, type, source_id, database_only_reason AS reason FROM pages WHERE type IN ('atom','event') AND deleted_at IS NULL ORDER BY type");
    expect(made.map(item => item.type)).toEqual(['atom', 'event']);
    for (const item of made) {
      expect(item).toMatchObject({ source_id: 'default', reason: null });
      if (item.type === 'atom') expect(atHead(root, item.slug)).toContain('Alice Example ships small changes.');
      await expect(op('get_page').handler({ ...ctx, remote: true }, { slug: item.slug })).rejects.toMatchObject({ code: 'page_not_found' });
    }
  }, { databaseUrl, setup }), 180_000);

  test('a private source stays unfederated when it is archived and restored', () => managedBrain(async ({ engine }) => {
    const config = async () => (await engine.readSourceState('private-notes'))!.config;
    for (const managed of [true, false]) {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
      await cli(() => runSources(engine, ['archive', 'private-notes']));
      const { out } = await cli(() => runSources(engine, ['restore', 'private-notes']));
      expect({ managed, out }).toEqual({ managed, out: expect.not.stringContaining('Re-federated') });
      expect({ managed, config: await config() }).toMatchObject({ managed, config: { federated: false, private_to: 'owner' } });
    }
    // A row that says both, from an older version or a hand edit, is read as unfederated.
    await engine.updateSourceConfig('private-notes', { federated: true });
    expect(isSourceFederated(await config())).toBe(false);
  }, { databaseUrl, setup: async brain => {
    setup(brain);
    await brain.engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES ('private-notes', 'private-notes', '{"private_to":"owner"}')`);
  } }), 120_000);

  test('sources set-private previews, sets, refuses what does not fit, and turns off', () => managedBrain(async ({ engine }) => {
    const run = (...args: string[]) => cli(() => runSources(engine, args));
    const setPrivate = (...args: string[]) => run('set-private', ...args, '--json').then(({ out, verdict }) => ({ ...JSON.parse(out), verdict }));
    const owner = async (id: string) => privateSourceOwner((await engine.readSourceState(id))!.config);
    expect(await setPrivate('private-notes', '--to', 'owner', '--dry-run')).toMatchObject({ before: null, private_to: 'owner', changed: true, dry_run: true, verdict: null });
    expect(await owner('private-notes')).toBeNull();
    expect(await setPrivate('private-notes', '--to', 'owner')).toMatchObject({ changed: true, next: ['gbrain', 'sources', 'canonical', 'private-notes', '--to', 'git', '--dry-run'], verdict: null });
    expect((await engine.readSourceState('private-notes'))!.config).toMatchObject({ strategy: 'markdown', canonical: 'git', private_to: 'owner' });
    expect(await setPrivate('private-notes', '--to', 'owner')).toMatchObject({ changed: false, verdict: null });
    for (const [id, to] of [['default', 'owner'], ['open', 'owner'], ['copy', 'owner'], ['second', 'owner'], ['missing', 'owner'], ['second', '--off']] as const) {
      expect({ id, ...(await setPrivate(id, '--to', to)) }).toMatchObject({ id, error: 'invalid_params', verdict: 2 });
      if (id !== 'missing') expect(await owner(id)).toBeNull();
    }
    expect(await setPrivate('second', '--to', 'alice-example')).toMatchObject({ error: 'access_member_invalid', verdict: 1 });
    await engine.executeRaw("INSERT INTO access_members(id) VALUES ('alice-example')");
    expect(await setPrivate('second', '--to', 'alice-example')).toMatchObject({ private_to: 'alice-example', changed: true, verdict: null });
    await expect(run('federate', 'private-notes')).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await setPrivate('private-notes', '--off')).toMatchObject({ before: 'owner', private_to: null, changed: true, verdict: null });
    expect(await owner('private-notes')).toBeNull();
    expect((await run('federate', 'private-notes')).out).toContain('is now federated');
    // A federation that is not committed yet is waited for, so the two settings never land together.
    let locked!: () => void, release!: () => void;
    const holds = new Promise<void>(resolve => { locked = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const federating = engine.transaction(async tx => { await tx.updateSourceConfig('late', { federated: true }); locked(); await gate; });
    await holds;
    const waiting = setPrivate('late', '--to', 'owner');
    await Bun.sleep(300);
    release();
    await federating;
    expect(await waiting).toMatchObject({ error: 'invalid_params', verdict: 2 });
    expect(await owner('late')).toBeNull();
    expect((await run('set-private', 'second', '--off')).out).toContain("is no longer alice-example's private source");
  }, { databaseUrl, setup: async brain => {
    setup(brain);
    await brain.engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES ('private-notes', 'private-notes', '{"strategy":"markdown","canonical":"git"}'), ('second', 'second', '{}'), ('late', 'late', '{}'), ('open', 'open', '{"federated":true}'), ('copy', 'copy', '{"mirror_read_only":true}')`);
  } }), 120_000);
});
