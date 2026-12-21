/**
 * Regression suite for garrytan/gbrain#13043:
 * Ordinary body-only writes (remember, add_timeline_entry, takes_add, append_page, forget)
 * and targeted frontmatter updates (add_tag, remove_tag, put_page, writePageThrough) on a
 * Git-backed brain must preserve the user's raw YAML frontmatter bytes — comments, formatting,
 * quoting, leading zeros (02134), trailing decimal zeros (1.10), bare ISO dates (2026-01-01),
 * >2^53 integers (1234567890123456789), empty frontmatter blocks, and LF/CRLF line endings.
 *
 * Runs on PGLite always, and on isolated PostgreSQL 16 when DATABASE_URL is set
 * (registered in test/postgres-unit-arms.txt). Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { liveFileDrift } from '../src/core/persistence/drift-conflicts.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { _resetWriteThroughCacheForTest, writePageThrough } from '../src/core/write-through.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const richFrontmatter = (title: string, extra: string[] = [], eol: '\n' | '\r\n' = '\n') => [
  '---',
  '# keep: user-authored frontmatter notes',
  `title: ${title}`,
  'type: person',
  '# keep: precision and format-sensitive scalars',
  'zip: 02134',
  'version: 1.10',
  'id_big: 1234567890123456789',
  'created: 2026-01-01',
  'label: "keep-double-quotes"',
  ...extra,
  '---',
  '',
].join(eol);

const extractRawHead = (text: string, eol: '\n' | '\r\n'): string => {
  const marker = `${eol}---${eol}`;
  const idx = text.indexOf(marker, 3);
  if (idx === -1) throw new Error('Closing frontmatter fence not found');
  return text.slice(0, idx + marker.length);
};

const assertPureEol = (text: string, eol: '\n' | '\r\n') => {
  if (eol === '\r\n') {
    expect(text).toContain('\r\n');
    expect(text).not.toMatch(/(?<!\r)\n/);
  } else {
    expect(text).not.toContain('\r\n');
  }
};

const assertRawValuesIntact = (text: string) => {
  expect(text).toContain('# keep: user-authored frontmatter notes');
  expect(text).toContain('# keep: precision and format-sensitive scalars');
  expect(text).toContain('zip: 02134');
  expect(text).toContain('version: 1.10');
  expect(text).toContain('id_big: 1234567890123456789');
  expect(text).toContain('created: 2026-01-01');
  expect(text).toContain('label: "keep-double-quotes"');
  expect(text).not.toContain('zip: 2134');
  expect(text).not.toContain('version: 1.1\n');
  expect(text).not.toContain('version: 1.1\r');
  expect(text).not.toContain('1234567890123456800');
  expect(text).not.toContain('2026-01-01T00:00:00.000Z');
};

const factsFenceBlock = (rows: string[], eol: '\n' | '\r\n' = '\n') => [
  '<!--- gbrain:facts:begin -->',
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
  ...rows,
  '<!--- gbrain:facts:end -->',
].join(eol);

const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<Record<string, any>>;

const strict = (engine: BrainEngine) =>
  engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);

const makeRemoteCtx = async (engine: BrainEngine, ctx: OperationContext): Promise<OperationContext> => {
  const clientId = `client-${randomUUID().slice(0, 8)}`;
  await engine.executeRaw(
    `INSERT INTO oauth_clients(client_id,client_secret_hash,client_name,scope,source_id) VALUES($1,'fixture-hash','example-client','read write','default')`,
    [clientId],
  );
  return {
    ...ctx,
    remote: true,
    transport: 'http',
    auth: { token: 'fixture', clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['read', 'write'], sourceId: 'default' },
  } as OperationContext;
};

const commitAll = (root: string, message: string) => {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message);
};

for (const backend of testBackends()) describe(`[${backend}] #13043 preserve YAML frontmatter on body-only and targeted writes`, () => {
  let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  let classicPglite: PGLiteEngine | undefined;
  beforeAll(async () => {
    if (backend === 'postgres') {
      pgTemplate = await persistencePostgresTemplate(requirePostgresTestDatabase());
    } else {
      classicPglite = new PGLiteEngine();
      await classicPglite.connect({});
      await classicPglite.initSchema();
    }
  }, 120_000);
  afterAll(async () => {
    await pgTemplate?.dispose();
    await classicPglite?.disconnect();
  });
  const brainOpts = (setup?: (brain: { engine: BrainEngine; root: string }) => Promise<void> | void) => ({
    ...(pgTemplate ? { open: () => pgTemplate!.clone() } : {}),
    setup: async (b: { engine: BrainEngine; root: string }) => {
      writeFileSync(join(b.root, '.gitignore'), '\n');
      durableGitRepo(b.root, ['.gitignore']);
      await setup?.(b);
    },
  });

  for (const eolKind of ['lf', 'crlf'] as const) {
    const eol: '\n' | '\r\n' = eolKind === 'crlf' ? '\r\n' : '\n';

    test(`ordinary body-only writes (remember, add_timeline_entry, takes_add, append_page, forget) preserve raw frontmatter (${eolKind})`, () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'people'), { recursive: true });
      const pages: Record<string, { title: string; body: string }> = {
        'people/alice-example': { title: 'Alice Example', body: `Alice Example leads platform work at Acme Example.${eol}${eol}Second line of notes.${eol}` },
        'people/bob-example': { title: 'Bob Example', body: `Bob Example leads design at Acme Example.${eol}` },
        'people/carol-example': { title: 'Carol Example', body: `Carol Example advises Acme Example.${eol}` },
        'people/dan-example': { title: 'Dan Example', body: `Dan Example builds tools at Acme Example.${eol}` },
        'people/erin-example': {
          title: 'Erin Example',
          body: `Erin Example works at Acme Example.${eol}${eol}## Facts${eol}${eol}${factsFenceBlock([
            '| 1 | Erin Example commutes by ferry | fact | 1.0 | world | medium | 2026-01-01 |  | test |  |',
          ], eol)}${eol}`,
        },
      };
      for (const [slug, spec] of Object.entries(pages)) {
        writeFileSync(join(root, `${slug}.md`), richFrontmatter(spec.title, [], eol) + spec.body);
      }
      commitAll(root, 'seed synthetic people');
      expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');

      // 1. remember (two back-to-back writes to verify subsequent writes also see no drift)
      const r1 = await call(ctx, 'remember', { entity: 'people/alice-example', fact: 'Alice Example prefers morning reviews', provenance: 'test', visibility: 'world' });
      expect(r1).toMatchObject({ state: 'committed', status: 'inserted' });
      const aliceAfter1 = readFileSync(join(root, 'people/alice-example.md'), 'utf8');
      expect(extractRawHead(aliceAfter1, eol)).toBe(richFrontmatter('Alice Example', [], eol));
      assertRawValuesIntact(aliceAfter1);
      assertPureEol(aliceAfter1, eol);
      expect(aliceAfter1).toContain('Alice Example prefers morning reviews');
      expect((await liveFileDrift(engine, 'default', 'people/alice-example')).reason).toBe('agrees');

      const r2 = await call(ctx, 'remember', { entity: 'people/alice-example', fact: 'Alice Example writes weekly memos', provenance: 'test', visibility: 'world' });
      expect(r2).toMatchObject({ state: 'committed', status: 'inserted' });
      const aliceAfter2 = readFileSync(join(root, 'people/alice-example.md'), 'utf8');
      expect(extractRawHead(aliceAfter2, eol)).toBe(richFrontmatter('Alice Example', [], eol));
      assertPureEol(aliceAfter2, eol);

      // 2. add_timeline_entry
      const tl = await call(ctx, 'add_timeline_entry', { slug: 'people/bob-example', date: '2026-03-15', summary: 'Reviewed Q2 roadmap' });
      expect(tl).toMatchObject({ state: 'committed', status: 'ok' });
      const bobAfter = readFileSync(join(root, 'people/bob-example.md'), 'utf8');
      expect(extractRawHead(bobAfter, eol)).toBe(richFrontmatter('Bob Example', [], eol));
      assertRawValuesIntact(bobAfter);
      assertPureEol(bobAfter, eol);
      expect(bobAfter).toContain('Reviewed Q2 roadmap');
      expect((await liveFileDrift(engine, 'default', 'people/bob-example')).reason).toBe('agrees');

      // 3. takes_add
      const tk = await call(ctx, 'takes_add', { slug: 'people/carol-example', holder: 'world', kind: 'take', claim: 'Small focused teams ship faster', weight: 0.8, source: 'test' });
      expect(tk).toMatchObject({ state: 'committed' });
      const carolAfter = readFileSync(join(root, 'people/carol-example.md'), 'utf8');
      expect(extractRawHead(carolAfter, eol)).toBe(richFrontmatter('Carol Example', [], eol));
      assertRawValuesIntact(carolAfter);
      assertPureEol(carolAfter, eol);
      expect(carolAfter).toContain('Small focused teams ship faster');
      expect((await liveFileDrift(engine, 'default', 'people/carol-example')).reason).toBe('agrees');

      // 4. append_page (1st write stamps trust_tier: agent_written; 2nd write keeps head verbatim)
      const ap1 = await call(ctx, 'append_page', { slug: 'people/dan-example', text: 'Appended synthetic progress update.' });
      expect(ap1).toMatchObject({ receipt: { state: 'committed' } });
      const danAfter1 = readFileSync(join(root, 'people/dan-example.md'), 'utf8');
      assertRawValuesIntact(danAfter1);
      assertPureEol(danAfter1, eol);
      expect(danAfter1).toContain(`trust_tier: agent_written${eol}`);
      expect(danAfter1).toContain('Appended synthetic progress update.');
      expect((await liveFileDrift(engine, 'default', 'people/dan-example')).reason).toBe('agrees');

      const ap2 = await call(ctx, 'append_page', { slug: 'people/dan-example', text: 'Second appended line.' });
      expect(ap2).toMatchObject({ receipt: { state: 'committed' } });
      const danAfter2 = readFileSync(join(root, 'people/dan-example.md'), 'utf8');
      expect(extractRawHead(danAfter2, eol)).toBe(extractRawHead(danAfter1, eol));
      assertPureEol(danAfter2, eol);
      expect(danAfter2).toContain('Second appended line.');

      // 5. forget (strikes row in facts fence)
      const [erinFact] = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id='default' AND entity_slug='people/erin-example' AND expired_at IS NULL LIMIT 1`,
      );
      expect(erinFact?.id).toBeDefined();
      const fg = await call(ctx, 'forget', { id: String(erinFact!.id) });
      expect(fg).toMatchObject({ state: 'committed', expired: true });
      const erinAfter = readFileSync(join(root, 'people/erin-example.md'), 'utf8');
      expect(extractRawHead(erinAfter, eol)).toBe(richFrontmatter('Erin Example', [], eol));
      assertRawValuesIntact(erinAfter);
      assertPureEol(erinAfter, eol);
      expect(erinAfter).toContain('~~Erin Example commutes by ferry~~');
      expect((await liveFileDrift(engine, 'default', 'people/erin-example')).reason).toBe('agrees');

      // Verify async Git effects settle cleanly with preserved files.
      await settleManagedGitEffects(engine);
      expect(git(root, 'status', '--porcelain')).toBe('');
    }, brainOpts()), 180_000);

    test(`empty frontmatter blocks and explicit frontmatter updates preserve comments, raw values, and EOL (${eolKind})`, () => managedBrain(async ({ engine, ctx, root }) => {
      mkdirSync(join(root, 'people'), { recursive: true });
      const emptyFile = `---${eol}---${eol}Finn Example works at Acme Example.${eol}`;
      const taggedFile = richFrontmatter('Grace Example', ['status: draft', 'obsolete: true', 'tags: [alpha]'], eol) + `Grace Example runs ops at Acme Example.${eol}`;
      writeFileSync(join(root, 'people/finn-example.md'), emptyFile);
      writeFileSync(join(root, 'people/grace-example.md'), taggedFile);
      commitAll(root, 'seed empty and tagged pages');
      expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');

      // Empty frontmatter + remember keeps empty frontmatter block intact.
      expect(await call(ctx, 'remember', { entity: 'people/finn-example', fact: 'Finn Example speaks French', provenance: 'test', visibility: 'world' }))
        .toMatchObject({ state: 'committed', status: 'inserted' });
      const finnAfterRemember = readFileSync(join(root, 'people/finn-example.md'), 'utf8');
      expect(finnAfterRemember.startsWith(`---${eol}---${eol}`)).toBe(true);
      assertPureEol(finnAfterRemember, eol);

      // Empty frontmatter + append_page cleanly splices trust_tier: agent_written inside empty block.
      expect(await call(ctx, 'append_page', { slug: 'people/finn-example', text: 'Appended to empty-fm page.' }))
        .toMatchObject({ receipt: { state: 'committed' } });
      const finnAfterAppend = readFileSync(join(root, 'people/finn-example.md'), 'utf8');
      expect(finnAfterAppend.startsWith(`---${eol}trust_tier: agent_written${eol}---${eol}`)).toBe(true);
      assertPureEol(finnAfterAppend, eol);
      expect((await liveFileDrift(engine, 'default', 'people/finn-example')).reason).toBe('agrees');

      // add_tag + remove_tag only touch tags, keeping comments & raw values.
      expect(await call(ctx, 'add_tag', { slug: 'people/grace-example', tag: 'beta' })).toMatchObject({ state: 'committed', status: 'ok' });
      const graceAfterTag = readFileSync(join(root, 'people/grace-example.md'), 'utf8');
      assertRawValuesIntact(graceAfterTag);
      assertPureEol(graceAfterTag, eol);
      expect(parseMarkdown(graceAfterTag, 'people/grace-example').tags.sort()).toEqual(['alpha', 'beta']);

      // Explicit frontmatter update via put_page updates only changed/added/removed keys.
      const snap = (await engine.readPageSnapshot('people/grace-example', { sourceId: 'default' }))!;
      const putRes = await call(ctx, 'put_page', {
        slug: 'people/grace-example',
        expected_revision: snap.revision,
        content: [
          '---',
          'type: person',
          'title: Grace Example',
          'zip: 2134',
          'version: 1.1',
          'id_big: 1234567890123456800',
          "created: '2026-01-01T00:00:00.000Z'",
          'label: keep-double-quotes',
          'status: active',
          'company: acme-example',
          'tags:',
          '  - alpha',
          '  - beta',
          '---',
          '',
          'Grace Example leads global ops at Acme Example.',
          '',
        ].join('\n'),
      });
      expect(putRes).toMatchObject({ state: 'committed' });
      const graceAfterPut = readFileSync(join(root, 'people/grace-example.md'), 'utf8');
      assertRawValuesIntact(graceAfterPut);
      assertPureEol(graceAfterPut, eol);
      expect(graceAfterPut).toContain(`status: active${eol}`);
      expect(graceAfterPut).toContain(`company: acme-example${eol}`);
      expect(graceAfterPut).not.toContain('obsolete:');
      expect(graceAfterPut).toContain('Grace Example leads global ops at Acme Example.');
      expect((await liveFileDrift(engine, 'default', 'people/grace-example')).reason).toBe('agrees');
    }, brainOpts()), 180_000);
  }

  test('remote=true body-only writes preserve frontmatter comments, raw values, and EOL', () => managedBrain(async ({ engine, ctx, root }) => {
    mkdirSync(join(root, 'people'), { recursive: true });
    const erinCrlf = richFrontmatter('Erin Example', [], '\r\n')
      + `Erin Example works at Acme Example.\r\n\r\n## Facts\r\n\r\n${factsFenceBlock([
        '| 1 | Erin Example commutes by ferry | fact | 1.0 | world | medium | 2026-01-01 |  | test |  |',
      ], '\r\n')}\r\n`;
    writeFileSync(join(root, 'people/alice-example.md'), richFrontmatter('Alice Example', [], '\n') + 'Alice Example works at Acme Example.\n');
    writeFileSync(join(root, 'people/erin-example.md'), erinCrlf);
    commitAll(root, 'seed remote test');
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');

    const remote = await makeRemoteCtx(engine, ctx);
    expect(await call(remote, 'remember', { entity: 'people/alice-example', fact: 'Alice Example speaks Spanish', provenance: 'remote-test', visibility: 'world' }))
      .toMatchObject({ state: 'committed', status: 'inserted' });
    const aliceAfter = readFileSync(join(root, 'people/alice-example.md'), 'utf8');
    expect(extractRawHead(aliceAfter, '\n')).toBe(richFrontmatter('Alice Example', [], '\n'));
    assertRawValuesIntact(aliceAfter);

    expect(await call(remote, 'append_page', { slug: 'people/alice-example', text: 'Remote appended line.' }))
      .toMatchObject({ receipt: { state: 'committed' } });
    const aliceAfterAppend = readFileSync(join(root, 'people/alice-example.md'), 'utf8');
    assertRawValuesIntact(aliceAfterAppend);
    expect(aliceAfterAppend).toContain('trust_tier: agent_written\n');
    expect(aliceAfterAppend).toContain('Remote appended line.');

    // Remote agent inserts an agent_written fact on a CRLF file, then forgets it — both preserve raw frontmatter & CRLF.
    const remErin = await call(remote, 'remember', { entity: 'people/erin-example', fact: 'Erin Example prefers evening calls', provenance: 'remote-test', visibility: 'world' });
    expect(remErin).toMatchObject({ state: 'committed', status: 'inserted' });
    const erinAfterRemember = readFileSync(join(root, 'people/erin-example.md'), 'utf8');
    expect(extractRawHead(erinAfterRemember, '\r\n')).toBe(richFrontmatter('Erin Example', [], '\r\n'));
    assertRawValuesIntact(erinAfterRemember);
    assertPureEol(erinAfterRemember, '\r\n');

    expect(await call(remote, 'forget', { id: String(remErin.id) })).toMatchObject({ state: 'committed', expired: true });
    const erinAfterForget = readFileSync(join(root, 'people/erin-example.md'), 'utf8');
    expect(extractRawHead(erinAfterForget, '\r\n')).toBe(richFrontmatter('Erin Example', [], '\r\n'));
    assertRawValuesIntact(erinAfterForget);
    assertPureEol(erinAfterForget, '\r\n');
    expect(erinAfterForget).toContain('~~Erin Example prefers evening calls~~');
  }, brainOpts()), 180_000);

  test('strict canonical Git landed replay completes against committed frontmatter-preserved bytes (LF and CRLF)', () => managedBrain(async ({ engine, ctx, root }) => {
    await strict(engine);
    mkdirSync(join(root, 'people'), { recursive: true });
    writeFileSync(
      join(root, 'people/erin-example.md'),
      richFrontmatter('Erin Example', [], '\r\n')
        + `Erin Example works at Acme Example.\r\n\r\n## Facts\r\n\r\n${factsFenceBlock([
          '| 1 | Erin Example commutes by ferry | fact | 1.0 | world | medium | 2026-01-01 |  | test |  |',
        ], '\r\n')}\r\n`,
    );
    writeFileSync(join(root, 'people/dan-example.md'), richFrontmatter('Dan Example', [], '\n') + 'Dan Example works at Acme Example.\n');
    commitAll(root, 'seed strict replay');
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');

    // 1. Strict forget on CRLF file crashes after door commit and replays cleanly against that commit.
    const [erinFact] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM facts WHERE source_id='default' AND entity_slug='people/erin-example' AND expired_at IS NULL LIMIT 1`,
    );
    const forgetReqId = randomUUID();
    let forgetCrashHead = '';
    installFaultHook(async (point, detail) => {
      if (point === 'publication:before_commit' && detail.requestId === forgetReqId && !forgetCrashHead) {
        forgetCrashHead = git(root, 'rev-parse', 'HEAD').trim();
        throw Object.assign(new Error('simulated crash after door commit'), { code: 'CONNECTION_CLOSED' });
      }
    });
    try {
      expect(await call(ctx, 'forget', { id: String(erinFact!.id), request_id: forgetReqId })).toMatchObject({ state: 'committed', expired: true });
    } finally { installFaultHook(undefined); }
    expect(forgetCrashHead).not.toBe('');
    expect(git(root, 'rev-parse', 'HEAD').trim()).toBe(forgetCrashHead);
    const erinAfter = readFileSync(join(root, 'people/erin-example.md'), 'utf8');
    expect(extractRawHead(erinAfter, '\r\n')).toBe(richFrontmatter('Erin Example', [], '\r\n'));
    assertRawValuesIntact(erinAfter);
    assertPureEol(erinAfter, '\r\n');

    // 2. Strict append_page (which splices trust_tier: agent_written) crashes after door commit and replays cleanly.
    const appendReqId = randomUUID();
    let appendCrashHead = '';
    installFaultHook(async (point, detail) => {
      if (point === 'publication:before_commit' && detail.requestId === appendReqId && !appendCrashHead) {
        appendCrashHead = git(root, 'rev-parse', 'HEAD').trim();
        throw Object.assign(new Error('simulated crash after door commit'), { code: 'CONNECTION_CLOSED' });
      }
    });
    try {
      expect(await call(ctx, 'append_page', { slug: 'people/dan-example', text: 'Strict landed append.', request_id: appendReqId })).toMatchObject({ receipt: { state: 'committed' } });
    } finally { installFaultHook(undefined); }
    expect(appendCrashHead).not.toBe('');
    expect(git(root, 'rev-parse', 'HEAD').trim()).toBe(appendCrashHead);
    const danAfter = readFileSync(join(root, 'people/dan-example.md'), 'utf8');
    assertRawValuesIntact(danAfter);
    expect(danAfter).toContain('trust_tier: agent_written\n');
    expect(danAfter).toContain('Strict landed append.');
  }, brainOpts()), 180_000);

  test('frontmatterDriftWrite splices body-only writes over drifted CRLF frontmatter preserving comments, raw values, and EOL', () => managedBrain(async ({ engine, ctx, root }) => {
    mkdirSync(join(root, 'people'), { recursive: true });
    const eol = '\r\n' as const;
    const initial = richFrontmatter('Hana Example', ['note_tag: initial'], eol) + `Hana Example leads product at Acme Example.${eol}`;
    const filePath = join(root, 'people/hana-example.md');
    writeFileSync(filePath, initial);
    commitAll(root, 'seed drifted crlf page');
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');

    // User edits ordinary frontmatter directly on disk in CRLF without syncing DB yet.
    const drifted = richFrontmatter('Hana Example', ['# user-added drift comment', 'note_tag: local-edit'], eol) + `Hana Example leads product at Acme Example.${eol}`;
    writeFileSync(filePath, drifted);
    expect((await liveFileDrift(engine, 'default', 'people/hana-example')).reason).toBe('file_database_drift');

    // Body-only remember succeeds via unified frontmatterDriftWrite, keeping user's drifted CRLF YAML intact.
    expect(await call(ctx, 'remember', { entity: 'people/hana-example', fact: 'Hana Example works in Tokyo', provenance: 'test', visibility: 'world' }))
      .toMatchObject({ state: 'committed', status: 'inserted' });
    const after = readFileSync(filePath, 'utf8');
    expect(extractRawHead(after, eol)).toBe(richFrontmatter('Hana Example', ['# user-added drift comment', 'note_tag: local-edit'], eol));
    assertRawValuesIntact(after);
    assertPureEol(after, eol);
    expect(after).toContain('Hana Example works in Tokyo');
  }, brainOpts()), 180_000);

  test('classic unmanaged writePageThrough preserves raw YAML frontmatter and EOL on LF and CRLF files', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-wt-classic-13043-'));
    const engine = backend === 'postgres' ? (await pgTemplate!.clone()) : { engine: classicPglite!, close: async () => {} };
    try {
      _resetWriteThroughCacheForTest();
      await engine.engine.setConfig('sync.repo_path', tmp);
      mkdirSync(join(tmp, 'people'), { recursive: true });
      for (const [slug, title, eol] of [
        ['people/classic-lf', 'Classic LF', '\n'],
        ['people/classic-crlf', 'Classic CRLF', '\r\n'],
      ] as const) {
        const initial = richFrontmatter(title, [], eol) + `Initial classic body.${eol}`;
        const filePath = join(tmp, `${slug}.md`);
        writeFileSync(filePath, initial);
        await importFromContent(engine.engine, slug, initial, { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
        const page = (await engine.engine.getPage(slug, { sourceId: 'default' }))!;
        await engine.engine.refreshPageBody(slug, 'default', 'Updated classic body line 1.\nUpdated classic body line 2.', '', page.content_hash ?? '');
        const res = await writePageThrough(engine.engine, slug, { sourceId: 'default', expectedFileBytes: initial });
        expect(res.written).toBe(true);
        const after = readFileSync(filePath, 'utf8');
        expect(extractRawHead(after, eol)).toBe(richFrontmatter(title, [], eol));
        assertRawValuesIntact(after);
        assertPureEol(after, eol);
        expect(after).toContain('Updated classic body line 1.');
      }
    } finally {
      await engine.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});
