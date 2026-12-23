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
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { liveFileDrift } from '../src/core/persistence/drift-conflicts.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { prepareFileTarget } from '../src/core/persistence/page-prepare.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { reconcileCanonical } from '../src/core/persistence/reconcile-merge.ts';
import { classifyDrift } from '../src/core/persistence/reconcile-additive.ts';
import { pushGitRoot } from '../src/core/persistence/effect-git.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { claimCoalescedGitEffects, singleFileGitEffect } from '../src/core/persistence/effect-journal.ts';
import { CONSUMER_CAPABILITIES } from '../src/core/persistence/consumer-heartbeat.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { screenSyncImport } from '../src/core/persistence/sync-prepare.ts';
import { readLedger, resetLedgerCacheForTests, type LedgerRecord } from '../src/core/git/commit-ledger.ts';
import { PUSH_SCAN_MAX_FILE_BYTES } from '../src/core/page-size-policy.ts';
import { pageBodySegmentedError } from '../src/core/page-body/page-shape.ts';
import { scanText } from '../src/core/secret-scan.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { _resetWriteThroughCacheForTest, writePageThrough } from '../src/core/write-through.ts';
import { recordFactWithdrawal } from '../src/core/facts/withdrawal.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { recordImportedFile } from '../src/core/persistence/plain-directory-drift.ts';
import { renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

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

      // add_tag + remove_tag (including removing the last tag) only touch tags, keeping comments & raw values.
      expect(await call(ctx, 'add_tag', { slug: 'people/grace-example', tag: 'beta' })).toMatchObject({ state: 'committed', status: 'ok' });
      const graceAfterTag = readFileSync(join(root, 'people/grace-example.md'), 'utf8');
      assertRawValuesIntact(graceAfterTag);
      assertPureEol(graceAfterTag, eol);
      expect(parseMarkdown(graceAfterTag, 'people/grace-example').tags.sort()).toEqual(['alpha', 'beta']);

      // Remove both tags via remove_tag -> tags key removed cleanly, comments & raw values preserved.
      expect(await call(ctx, 'remove_tag', { slug: 'people/grace-example', tag: 'beta' })).toMatchObject({ state: 'committed', status: 'ok' });
      expect(await call(ctx, 'remove_tag', { slug: 'people/grace-example', tag: 'alpha' })).toMatchObject({ state: 'committed', status: 'ok' });
      const graceNoTags = readFileSync(join(root, 'people/grace-example.md'), 'utf8');
      assertRawValuesIntact(graceNoTags);
      assertPureEol(graceNoTags, eol);
      expect(parseMarkdown(graceNoTags, 'people/grace-example').tags).toEqual([]);
      expect(graceNoTags).not.toMatch(/^tags:/m);
      // Re-add alpha and beta for the subsequent put_page test.
      expect(await call(ctx, 'add_tag', { slug: 'people/grace-example', tag: 'alpha' })).toMatchObject({ state: 'committed', status: 'ok' });
      expect(await call(ctx, 'add_tag', { slug: 'people/grace-example', tag: 'beta' })).toMatchObject({ state: 'committed', status: 'ok' });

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
          "id_big: '1234567890123456789'",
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

  test('#8896 secret-scan non-exemption: uncommitted secret in YAML comment is never exempted as verified on strict door or async Git effect', () => withEnv({ GBRAIN_SECRETS_ON_PUSH: 'refuse', GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, () => managedBrain(async ({ engine, ctx, root }) => {
    const samplePat = 'ghp_' + 'Zt4q'.repeat(9);
    const expectSecretRefusal = async () => {
      try { await pushGitRoot(root); } catch (e) { return e as { code?: string }; }
      throw new Error('expected pushGitRoot to refuse with publish_secret_found');
    };
    const remoteDir = mkdtempSync(join(tmpdir(), 'gbrain-13043-remote-'));
    try {
      git(remoteDir, 'init', '-q', '--bare', '-b', 'main');
      git(root, 'branch', '-M', 'main');
      git(root, 'remote', 'add', 'origin', remoteDir);
      mkdirSync(join(root, 'people'), { recursive: true });
      const alicePath = join(root, 'people/alice-example.md');
      const bobPath = join(root, 'people/bob-example.md');
      writeFileSync(alicePath, richFrontmatter('Alice Example', [], '\n') + 'Alice Example works at Acme Example.\n');
      writeFileSync(bobPath, richFrontmatter('Bob Example', [], '\n') + 'Bob Example works at Acme Example.\n');
      commitAll(root, 'seed clean pages');
      git(root, 'push', '-q', '-u', 'origin', 'main');
      expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');

      const seedHead = git(root, 'rev-parse', 'HEAD').trim();
      // 1. Non-strict async Git effect: inject uncommitted secret-shaped YAML comment on disk before remember.
      writeFileSync(alicePath, richFrontmatter('Alice Example', [`# leaked: ${samplePat}`], '\n') + 'Alice Example works at Acme Example.\n');
      expect(await call(ctx, 'remember', { entity: 'people/alice-example', fact: 'Alice Example enjoys tea', provenance: 'test', visibility: 'world' }))
        .toMatchObject({ state: 'committed', status: 'inserted' });
      // Drain the async Git effect: it must commit locally with verified: false, then hold push on publish_secret_found.
      for (let i = 0; i < 20; i++) {
        await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
        const held = await engine.executeRaw<{ state: string; error_code: string | null }>(
          `SELECT state, error_code FROM persistence_effects WHERE source_id='default' AND kind='git' AND error_code='publish_secret_found'`,
        );
        if (held.length > 0) break;
        await Bun.sleep(50);
      }
      resetLedgerCacheForTests();
      const nonStrictCommit = git(root, 'rev-parse', 'HEAD').trim();
      expect(nonStrictCommit).not.toBe(seedHead);
      const isCommit = (r: LedgerRecord): r is Extract<LedgerRecord, { e: 'commit' }> => r.e === 'commit';
      const nonStrictEntry = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === nonStrictCommit);
      expect(nonStrictEntry).toBeDefined();
      expect(nonStrictEntry?.verified).toBeUndefined();
      const heldEffects = await engine.executeRaw<{ state: string; error_code: string | null }>(
        `SELECT state, error_code FROM persistence_effects WHERE source_id='default' AND kind='git' AND state <> 'committed'`,
      );
      expect(heldEffects.some(r => r.error_code === 'publish_secret_found')).toBe(true);
      expect(git(remoteDir, 'rev-parse', 'refs/heads/main').trim()).toBe(seedHead);
      // Direct pushGitRoot must also scan the unverified commit and refuse push with publish_secret_found.
      expect((await expectSecretRefusal()).code).toBe('publish_secret_found');
      expect(git(remoteDir, 'rev-parse', 'refs/heads/main').trim()).toBe(seedHead);

      // 2. Strict canonical Git door commit: inject uncommitted secret-shaped inline trailing YAML comment on disk before remember.
      await strict(engine);
      writeFileSync(bobPath, richFrontmatter('Bob Example', [], '\n').replace('zip: 02134\n', `zip: 02134 # ${samplePat}\n`) + 'Bob Example works at Acme Example.\n');
      const strictRes = await call(ctx, 'remember', { entity: 'people/bob-example', fact: 'Bob Example enjoys coffee', provenance: 'test', visibility: 'world' });
      expect(strictRes).toMatchObject({ state: 'committed', status: 'inserted' });
      resetLedgerCacheForTests();
      const strictCommit = strictRes.persistence.git_commit as string;
      const strictEntry = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === strictCommit);
      expect(strictEntry).toBeDefined();
      expect(strictEntry?.verified).toBeUndefined();
      expect((await expectSecretRefusal()).code).toBe('publish_secret_found');
      expect(git(remoteDir, 'rev-parse', 'refs/heads/main').trim()).toBe(seedHead);
    } finally {
      resetLedgerCacheForTests();
      rmSync(remoteDir, { recursive: true, force: true });
    }
  }, brainOpts())), 180_000);

  test('prepareFileTarget never emits a preserved CRLF file exceeding PUSH_SCAN_MAX_FILE_BYTES', () => managedBrain(async ({ engine, root }) => {
    mkdirSync(join(root, 'notes'), { recursive: true });
    // Create a valid CRLF page whose body is ~1.1M short lines (~23 MiB CRLF, under PAGE_MAX_BYTES),
    // then prepare a write whose LF render is just under 25 MiB while CRLF expansion exceeds PUSH_SCAN_MAX_FILE_BYTES.
    const headCrlf = '---\r\n# keep: large-page comment\r\ntitle: Large CRLF\r\ntype: note\r\nzip: 02134\r\n---\r\n\r\n';
    const smallBody = 'Line.\r\n'.repeat(10);
    const filePath = join(root, 'notes/large-crlf.md');
    writeFileSync(filePath, headCrlf + smallBody);
    commitAll(root, 'seed large crlf');
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');

    const snap = (await engine.readPageSnapshot('notes/large-crlf', { sourceId: 'default' }))!;
    const binding = (await getWorktreeBinding(engine, 'default'))!;
    // 1,350,000 lines * 19 bytes = 25,650,000 bytes LF (<= 26,214,400); CRLF adds 1,350,000 bytes -> 27,000,000 bytes (> 26,214,400).
    const bigLfBody = '123456789012345678\n'.repeat(1_350_000);
    const incomingLf = `---\ntype: note\ntitle: Large CRLF\nzip: 2134\n---\n\n${bigLfBody}`;
    expect(Buffer.byteLength(incomingLf, 'utf8')).toBeLessThanOrEqual(PUSH_SCAN_MAX_FILE_BYTES);
    expect(Buffer.byteLength(incomingLf.replace(/\n/g, '\r\n'), 'utf8')).toBeGreaterThan(PUSH_SCAN_MAX_FILE_BYTES);

    // Must refuse without emitting >25 MiB AND without silently wiping raw comments / zip: 02134 via canonical LF fallback.
    let err: { code?: string; detail?: string } | undefined;
    try {
      await prepareFileTarget(
        engine,
        { source_id: 'default', worktree_id: binding.worktree_id, slug: 'notes/large-crlf' },
        snap,
        incomingLf,
      );
    } catch (e) {
      err = e as { code?: string; detail?: string };
    }
    expect(err?.code).toBe('request_too_large');
    expect(err?.detail).toBe('frontmatter_over_push_scan_cap');
    expect(readFileSync(filePath, 'utf8')).toBe(headCrlf + smallBody);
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

      // Updating page.type on an implicit-type file and adding embed_skip must splice both keys while preserving comments & raw values.
      const implicitSlug = 'people/classic-retype';
      const implicitInitial = [
        '---',
        '# keep: implicit-type file comment',
        'title: Classic Retype',
        'zip: 02134',
        '---',
        '',
        'Initial retype body.',
        '',
      ].join('\n');
      const implicitPath = join(tmp, `${implicitSlug}.md`);
      writeFileSync(implicitPath, implicitInitial);
      await importFromContent(engine.engine, implicitSlug, implicitInitial, { noEmbed: true, sourceId: 'default', sourcePath: `${implicitSlug}.md` });
      const implicitPage = (await engine.engine.getPage(implicitSlug, { sourceId: 'default' }))!;
      await engine.engine.putPage(implicitSlug, {
        type: 'company',
        title: implicitPage.title,
        compiled_truth: 'Updated retype body.',
        timeline: '',
        frontmatter: { ...implicitPage.frontmatter, embed_skip: true },
      }, { sourceId: 'default' });
      // Omit expectedFileBytes to also exercise the disk-read fallback path.
      const retypeRes = await writePageThrough(engine.engine, implicitSlug, { sourceId: 'default' });
      expect(retypeRes.written).toBe(true);
      const retypeAfter = readFileSync(implicitPath, 'utf8');
      expect(retypeAfter).toContain('# keep: implicit-type file comment\n');
      expect(retypeAfter).toContain('zip: 02134\n');
      expect(retypeAfter).toContain('type: company\n');
      expect(retypeAfter).toContain('embed_skip: true\n');
      expect(parseMarkdown(retypeAfter, implicitSlug).type).toBe('company');
      expect(parseMarkdown(retypeAfter, implicitSlug).frontmatter.embed_skip).toBe(true);

      // Malformed existing YAML falls back cleanly to canonical render when expectedFileBytes is omitted.
      const badYamlSlug = 'people/classic-bad-yaml';
      const badYamlPath = join(tmp, `${badYamlSlug}.md`);
      await engine.engine.putPage(badYamlSlug, {
        type: 'person',
        title: 'Classic Bad Yaml',
        compiled_truth: 'Recovered body.',
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'default' });
      writeFileSync(badYamlPath, '---\n: broken: [yaml\n---\n\nOld\n');
      const badYamlRes = await writePageThrough(engine.engine, badYamlSlug, { sourceId: 'default' });
      expect(badYamlRes.written).toBe(true);
      expect(parseMarkdown(readFileSync(badYamlPath, 'utf8'), badYamlSlug).compiled_truth).toBe('Recovered body.');

      // Symlink target is skipped by lstatSync.isFile() during frontmatter pre-read and safely replaced with canonical render.
      const symSlug = 'people/classic-symlink';
      const symTarget = join(tmp, 'people/symlink-target-secret.md');
      const symPath = join(tmp, `${symSlug}.md`);
      writeFileSync(symTarget, '---\n# should-not-be-copied-from-symlink\ntitle: Classic Symlink\ntype: person\n---\n\nTarget\n');
      symlinkSync(symTarget, symPath);
      await engine.engine.putPage(symSlug, {
        type: 'person',
        title: 'Classic Symlink',
        compiled_truth: 'Fresh canonical body.',
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'default' });
      const symRes = await writePageThrough(engine.engine, symSlug, { sourceId: 'default' });
      expect(symRes.written).toBe(true);
      expect(readFileSync(symPath, 'utf8')).not.toContain('# should-not-be-copied-from-symlink');

      // Unmanaged LF import + CRLF writePageThrough followed by importFromContent must settle as a no-op (no duplicate version or revision bump).
      const crlfResyncSlug = 'people/classic-crlf-noop';
      const crlfResyncPath = join(tmp, `${crlfResyncSlug}.md`);
      const crlfSeed = richFrontmatter('Classic CRLF Noop', [], '\r\n') + 'Seed classic CRLF body.\r\n';
      writeFileSync(crlfResyncPath, crlfSeed);
      await importFromContent(engine.engine, crlfResyncSlug, crlfSeed, { noEmbed: true, sourceId: 'default', sourcePath: `${crlfResyncSlug}.md` });
      // Update DB via importFromContent with LF body (matching real put_page/edit_page flow where text_projection_revision stays current).
      const lfUpdated = richFrontmatter('Classic CRLF Noop', [], '\n') + 'Updated classic LF body line 1.\nUpdated classic LF body line 2.\n';
      await importFromContent(engine.engine, crlfResyncSlug, lfUpdated, { noEmbed: true, sourceId: 'default', sourcePath: `${crlfResyncSlug}.md` });
      const wtNoopRes = await writePageThrough(engine.engine, crlfResyncSlug, { sourceId: 'default', expectedFileBytes: crlfSeed });
      expect(wtNoopRes.written).toBe(true);
      const crlfWritten = readFileSync(crlfResyncPath, 'utf8');
      assertPureEol(crlfWritten, '\r\n');
      assertRawValuesIntact(crlfWritten);
      const crlfBeforeSync = (await engine.engine.getPage(crlfResyncSlug, { sourceId: 'default' }))!;
      const versionsBefore = await engine.engine.executeRaw<{ n: number }>(`SELECT COUNT(*)::int AS n FROM page_versions WHERE page_id=$1`, [crlfBeforeSync.id]);
      const reimportRes = await importFromContent(engine.engine, crlfResyncSlug, crlfWritten, {
        noEmbed: true, sourceId: 'default', sourcePath: `${crlfResyncSlug}.md`,
      });
      expect(reimportRes.status).toBe('skipped');
      const crlfAfterSync = (await engine.engine.getPage(crlfResyncSlug, { sourceId: 'default' }))!;
      expect(crlfAfterSync.knowledge_revision).toBe(crlfBeforeSync.knowledge_revision);
      const versionsAfter = await engine.engine.executeRaw<{ n: number }>(`SELECT COUNT(*)::int AS n FROM page_versions WHERE page_id=$1`, [crlfBeforeSync.id]);
      expect(versionsAfter[0]!.n).toBe(versionsBefore[0]!.n);

      // CRLF preservation exceeding PUSH_SCAN_MAX_FILE_BYTES while LF fits refuses instead of silently stripping raw YAML/CRLF.
      const bigCrlfSlug = 'people/classic-big-crlf';
      const bigCrlfPath = join(tmp, `${bigCrlfSlug}.md`);
      const bigSeed = '---\r\n# keep-big-comment\r\ntitle: Big Crlf\r\ntype: person\r\nzip: 02134\r\n---\r\n\r\nSeed.\r\n';
      writeFileSync(bigCrlfPath, bigSeed);
      const lineLf = 'abcdefghij123456789\n';
      const bigLineCount = Math.floor((PUSH_SCAN_MAX_FILE_BYTES - 500_000) / lineLf.length);
      const bigBody = lineLf.repeat(bigLineCount).trimEnd();
      await engine.engine.putPage(bigCrlfSlug, {
        type: 'person',
        title: 'Big Crlf',
        compiled_truth: bigBody,
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'default' });
      const bigRes = await writePageThrough(engine.engine, bigCrlfSlug, { sourceId: 'default' });
      expect(bigRes).toEqual({ written: false, skipped: 'over_push_scan_cap' });
      expect(readFileSync(bigCrlfPath, 'utf8')).toBe(bigSeed);
    } finally {
      await engine.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  test('three_way_head_fence=true retries push cleanly after transient push failure on unverified_raw_frontmatter', () => withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, () => managedBrain(async ({ engine, ctx, root }) => {
    const remoteDir = mkdtempSync(join(tmpdir(), 'gbrain-13043-fence-remote-'));
    try {
      git(remoteDir, 'init', '-q', '--bare', '-b', 'main');
      git(root, 'branch', '-M', 'main');
      git(root, 'remote', 'add', 'origin', remoteDir);
      mkdirSync(join(root, 'people'), { recursive: true });
      const alicePath = join(root, 'people/alice-example.md');
      writeFileSync(alicePath, richFrontmatter('Alice Example', [], '\n') + 'Alice Example works at Acme Example.\n');
      commitAll(root, 'seed commented page');
      git(root, 'push', '-q', '-u', 'origin', 'main');
      expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
      await engine.setConfig('persistence.three_way_head_fence', 'true');

      const isCommit = (r: LedgerRecord): r is Extract<LedgerRecord, { e: 'commit' }> => r.e === 'commit';

      // Case A: committed raw frontmatter already in HEAD stays verified=true and retries push cleanly.
      git(root, 'remote', 'set-url', 'origin', join(remoteDir, 'missing-remote.git'));
      expect(await call(ctx, 'remember', { entity: 'people/alice-example', fact: 'Alice Example hikes on weekends', provenance: 'test', visibility: 'world' }))
        .toMatchObject({ state: 'committed', status: 'inserted' });
      await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
      const verifiedHead = git(root, 'rev-parse', 'HEAD').trim();
      resetLedgerCacheForTests();
      const verifiedEntry = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === verifiedHead);
      expect(verifiedEntry?.verified).toBe(true);
      git(root, 'remote', 'set-url', 'origin', remoteDir);
      await engine.transaction(async tx => {
        await tx.executeRaw(`SELECT set_config('gbrain.persistence_protocol', '2', true)`);
        await tx.executeRaw(`UPDATE persistence_effects SET next_attempt_at = now() WHERE source_id='default' AND kind='git'`);
      });
      await settleManagedGitEffects(engine);
      expect(git(remoteDir, 'rev-parse', 'refs/heads/main').trim()).toBe(verifiedHead);

      // Case B: an uncommitted raw YAML comment (not in HEAD) keeps verified=undefined and still retries push cleanly without head_pin_mismatch.
      writeFileSync(alicePath, readFileSync(alicePath, 'utf8').replace('zip: 02134\n', '# uncommitted local note\nzip: 02134\n'));
      git(root, 'remote', 'set-url', 'origin', join(remoteDir, 'missing-remote.git'));
      expect(await call(ctx, 'remember', { entity: 'people/alice-example', fact: 'Alice Example bikes on Sundays', provenance: 'test', visibility: 'world' }))
        .toMatchObject({ state: 'committed', status: 'inserted' });
      await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
      const committedHead = git(root, 'rev-parse', 'HEAD').trim();
      resetLedgerCacheForTests();
      const entry = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === committedHead);
      expect(entry).toBeDefined();
      expect(entry?.verified).toBeUndefined();

      git(root, 'remote', 'set-url', 'origin', remoteDir);
      await engine.transaction(async tx => {
        await tx.executeRaw(`SELECT set_config('gbrain.persistence_protocol', '2', true)`);
        await tx.executeRaw(`UPDATE persistence_effects SET next_attempt_at = now() WHERE source_id='default' AND kind='git'`);
      });
      await settleManagedGitEffects(engine);
      expect(git(remoteDir, 'rev-parse', 'refs/heads/main').trim()).toBe(committedHead);
      const finalDisk = readFileSync(alicePath, 'utf8');
      expect(finalDisk).toContain('# uncommitted local note');
      assertRawValuesIntact(finalDisk);
    } finally {
      resetLedgerCacheForTests();
      rmSync(remoteDir, { recursive: true, force: true });
    }
  }, brainOpts())), 180_000);

  test('managed sync after CRLF, omitted-type, and DB-only safety-key body writes settles cleanly without worktree_dirty, re-import, or comment loss', () => managedBrain(async ({ engine, ctx, root }) => {
    const crlfPath = join(root, 'people/alice-example.md');
    const omittedTypePath = join(root, 'notes/omitted-type.md');
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');

    // Body-only writes on both pages (before Git effects settle).
    expect(await call(ctx, 'remember', { entity: 'people/alice-example', fact: 'Alice Example prefers CRLF', provenance: 'test', visibility: 'world' }))
      .toMatchObject({ state: 'committed', status: 'inserted' });
    expect(await call(ctx, 'append_page', { slug: 'notes/omitted-type', text: 'Appended line.' }))
      .toMatchObject({ receipt: { state: 'committed' } });

    // Pre-commit managed sync must not fail with worktree_dirty/source_changed on gbrain's own uncommitted writes.
    const preSync = await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    expect(preSync.failures ?? []).toHaveLength(0);
    expect(preSync.status).not.toBe('blocked_by_failures');

    // Commit Git effects, capture revision & version counts, then run post-commit managed sync: must be a clean no-op.
    await settleManagedGitEffects(engine);
    const aliceBefore = (await engine.getPage('people/alice-example', { sourceId: 'default' }))!;
    const aliceVersBefore = await engine.executeRaw<{ n: number }>(`SELECT COUNT(*)::int AS n FROM page_versions WHERE page_id=$1`, [aliceBefore.id]);
    const omittedBefore = (await engine.getPage('notes/omitted-type', { sourceId: 'default' }))!;

    const postSync = await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    expect(postSync.failures ?? []).toHaveLength(0);
    expect(postSync.chunksCreated).toBe(0);
    const aliceAfter = (await engine.getPage('people/alice-example', { sourceId: 'default' }))!;
    const aliceVersAfter = await engine.executeRaw<{ n: number }>(`SELECT COUNT(*)::int AS n FROM page_versions WHERE page_id=$1`, [aliceBefore.id]);
    expect(aliceAfter.knowledge_revision).toBe(aliceBefore.knowledge_revision);
    expect(aliceVersAfter[0]!.n).toBe(aliceVersBefore[0]!.n);

    // Both raw YAML comments and CRLF remain intact after sync, and reconcileCanonical/classifyDrift report no_drift on CRLF.
    const crlfDisk = readFileSync(crlfPath, 'utf8');
    assertRawValuesIntact(crlfDisk);
    assertPureEol(crlfDisk, '\r\n');
    const crlfSnap = (await engine.readPageSnapshot('people/alice-example', { sourceId: 'default' }))!;
    const crlfParsed = parseMarkdown(crlfDisk, 'people/alice-example');
    expect(classifyDrift(reconcileCanonical(crlfParsed, crlfParsed.tags), reconcileCanonical(crlfSnap.page, crlfSnap.tags)).verdict).toBe('no_drift');
    const omittedDisk = readFileSync(omittedTypePath, 'utf8');
    expect(omittedDisk).toContain('# keep: omitted type comment\n');
    expect(omittedDisk).toContain('zip: 02134\n');
    expect((await engine.getPage('notes/omitted-type', { sourceId: 'default' }))!.type).toBe(omittedBefore.type);

    // Managed sync canonical overlay writeback (e.g. a file edit that omits a DB-held tag) preserves raw YAML comments & CRLF.
    await call(ctx, 'add_tag', { slug: 'people/alice-example', tag: 'db-overlay-tag' });
    await settleManagedGitEffects(engine);
    const editedWithoutDbTag = crlfDisk.replace('Alice Example works at Acme Example.', 'Alice Example leads engineering at Acme Example.');
    writeFileSync(crlfPath, editedWithoutDbTag);
    commitAll(root, 'external body edit without db-held tag');
    const overlaySync = await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    expect(overlaySync.failures ?? []).toHaveLength(0);
    await settleManagedGitEffects(engine);
    const afterOverlayDisk = readFileSync(crlfPath, 'utf8');
    assertRawValuesIntact(afterOverlayDisk);
    assertPureEol(afterOverlayDisk, '\r\n');
    expect(afterOverlayDisk).toContain('Alice Example leads engineering at Acme Example.');
    expect(parseMarkdown(afterOverlayDisk, 'people/alice-example').tags).toContain('db-overlay-tag');
  }, {
    ...brainOpts(),
    setup: async ({ engine, root }) => {
      mkdirSync(join(root, 'people'), { recursive: true });
      mkdirSync(join(root, 'notes'), { recursive: true });
      const crlfPath = join(root, 'people/alice-example.md');
      writeFileSync(crlfPath, richFrontmatter('Alice Example', [], '\r\n') + 'Alice Example works at Acme Example.\r\n');
      const omittedTypeContent = [
        '---',
        '# keep: omitted type comment',
        'title: Omitted Type Example',
        'zip: 02134',
        '---',
        '',
        'Initial body.',
        '',
      ].join('\n');
      writeFileSync(join(root, 'notes/omitted-type.md'), omittedTypeContent);
      durableGitRepo(root, ['people/alice-example.md', 'notes/omitted-type.md']);
      // Pre-activation DB state: omitted-type page stored as type='person' with DB-only embed_skip.
      await importFromContent(engine, 'notes/omitted-type', omittedTypeContent, { noEmbed: true, sourceId: 'default', sourcePath: 'notes/omitted-type.md' });
      await engine.executeRaw(
        `UPDATE pages SET type='person', frontmatter = frontmatter || '{"embed_skip": true}'::jsonb WHERE source_id='default' AND slug='notes/omitted-type'`,
      );
    },
  }), 180_000);

  test('coordinated put_page with EOL-only LF<->CRLF diff completes as clean no-op without crashing verifyPageReadable', () => managedBrain(async ({ engine, ctx, root }) => {
    await engine.setConfig('persistence.single_write_group', 'true');
    const lfContent = [
      '---',
      'title: Coordinated EOL Page',
      'type: note',
      '---',
      '',
      'First body line.',
      'Second body line.',
      '',
    ].join('\n');
    const crlfContent = lfContent.replace(/\n/g, '\r\n');

    const created = await call(ctx, 'put_page', { slug: 'notes/eol-roundtrip', content: lfContent });
    expect(created).toMatchObject({ state: 'committed' });
    const afterCreate = (await engine.getPage('notes/eol-roundtrip', { sourceId: 'default' }))!;
    const diskPath = join(root, 'notes/eol-roundtrip.md');
    const diskAfterCreate = readFileSync(diskPath, 'utf8');

    // 1. Direct LF -> CRLF EOL-only coordinated put_page must complete as a clean no-op (no crash).
    const crlfPut = await call(ctx, 'put_page', {
      slug: 'notes/eol-roundtrip',
      content: crlfContent,
      expected_revision: afterCreate.knowledge_revision,
    });
    expect(crlfPut).toMatchObject({ state: 'committed', status: 'skipped', noop: true });
    expect((await engine.getPage('notes/eol-roundtrip', { sourceId: 'default' }))!.knowledge_revision).toBe(afterCreate.knowledge_revision);
    expect(readFileSync(diskPath, 'utf8')).toBe(diskAfterCreate);

    // 2. LF -> CRLF with a caller-supplied server-owned provenance key that prepareFrontmatter drops:
    //    bypasses the pre-import no-op check, enters importFromContent -> sameContentAnyKeyOrder -> post-import no-op check.
    const crlfWithIgnoredProvenance = [
      '---',
      'title: Coordinated EOL Page',
      'type: note',
      'source_kind: ignored-caller-stamp',
      '---',
      '',
      'First body line.',
      'Second body line.',
      '',
    ].join('\r\n');
    const provPut = await call(ctx, 'put_page', {
      slug: 'notes/eol-roundtrip',
      content: crlfWithIgnoredProvenance,
      expected_revision: afterCreate.knowledge_revision,
    });
    expect(provPut).toMatchObject({ state: 'committed', status: 'skipped', noop: true });
    expect((await engine.getPage('notes/eol-roundtrip', { sourceId: 'default' }))!.knowledge_revision).toBe(afterCreate.knowledge_revision);

    // 3. Reverse direction: CRLF page on disk, LF-only coordinated put_page must also settle as a clean no-op.
    const crlfSlug = 'notes/eol-reverse';
    expect(await call(ctx, 'put_page', { slug: crlfSlug, content: crlfContent })).toMatchObject({ state: 'committed' });
    const revBefore = (await engine.getPage(crlfSlug, { sourceId: 'default' }))!.knowledge_revision;
    const lfPut = await call(ctx, 'put_page', { slug: crlfSlug, content: lfContent, expected_revision: revBefore });
    expect(lfPut).toMatchObject({ state: 'committed', status: 'skipped', noop: true });
    expect((await engine.getPage(crlfSlug, { sourceId: 'default' }))!.knowledge_revision).toBe(revBefore);
  }, brainOpts()), 180_000);

  test('committed raw frontmatter stays verified so pre-push secret scan does not redact or block user body links (redact + refuse)', async () => {
    const signedUrl = `https://downloads.example.invalid/report.pdf?X-Amz-Credential=${'AKIA' + 'M4KP' + '00' + 'Z8R2T6N1Q5'}%2F20260301&X-Amz-Expires=600`;
    expect(scanText(signedUrl).map(f => f.pattern)).toEqual(['aws_access_key']);

    for (const onPush of [undefined, 'refuse'] as const) {
      const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13043-body-link-')));
      const remoteDir = join(scratch, 'remote.git');
      const childCli = join(scratch, 'gbrain-cli');
      try {
        mkdirSync(remoteDir);
        git(remoteDir, 'init', '-q', '--bare', '-b', 'main');
        writeFileSync(childCli, `#!/bin/sh\nexec '${process.execPath}' '${resolve(import.meta.dir, '../src/cli.ts')}' "$@"\n`);
        chmodSync(childCli, 0o700);
        await withEnv({
          GBRAIN_SECRETS_ON_PUSH: onPush,
          GBRAIN_JOB_CHILD_CLI: childCli,
          GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
          GBRAIN_AUDIT_DIR: join(scratch, 'audit'),
        }, () => managedBrain(async ({ engine, ctx, root }) => {
          expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
          await call(ctx, 'append_page', { slug: 'people/alice-example', text: `Quarterly link: ${signedUrl}` });
          await settleManagedGitEffects(engine);
          const disk = readFileSync(join(root, 'people/alice-example.md'), 'utf8');
          const page = (await engine.getPage('people/alice-example', { sourceId: 'default' }))!;
          const remoteBody = git(remoteDir, 'show', 'main:people/alice-example.md');
          expect(disk).toContain(signedUrl);
          expect(page.compiled_truth).toContain(signedUrl);
          expect(remoteBody).toContain(signedUrl);
          expect(git(remoteDir, 'rev-parse', 'refs/heads/main').trim()).toBe(git(root, 'rev-parse', 'HEAD').trim());
          assertRawValuesIntact(disk);
        }, {
          ...brainOpts(),
          setup: ({ root }) => {
            mkdirSync(join(root, 'people'), { recursive: true });
            writeFileSync(join(root, 'people/alice-example.md'), richFrontmatter('Alice Example', [], '\n') + 'Alice Example works at Acme Example.\n');
            durableGitRepo(root, ['people/alice-example.md']);
            git(root, 'branch', '-M', 'main');
            git(root, 'remote', 'add', 'origin', remoteDir);
            git(root, 'push', '-q', '-u', 'origin', 'main');
          },
        }));
      } finally {
        resetLedgerCacheForTests();
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  }, 240_000);

  for (const eol of ['\n', '\r\n'] as const) {
    const label = eol === '\r\n' ? 'crlf' : 'lf';
    test(`non-strict YAML frontmatter readable by parseMarkdown (unquoted colon & bracketed title) preserves raw lines (${label})`, () => managedBrain(async ({ engine, ctx, root }) => {
      expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
      expect((await engine.getPage('notes/colon-title', { sourceId: 'default' }))?.title).toBe('Re: budget for Q3');
      expect((await engine.getPage('notes/bracket-title', { sourceId: 'default' }))?.title).toBe('[Draft] Budget for Q3');

      await call(ctx, 'add_timeline_entry', { slug: 'notes/colon-title', date: '2026-03-05', summary: 'Budget approved' });
      await call(ctx, 'append_page', { slug: 'notes/colon-title', text: 'Follow-up note.' });
      await call(ctx, 'add_tag', { slug: 'notes/colon-title', tag: 'finance' });
      await call(ctx, 'remove_tag', { slug: 'notes/colon-title', tag: 'finance' });

      await call(ctx, 'append_page', { slug: 'notes/bracket-title', text: 'Reviewed draft.' });
      await call(ctx, 'add_tag', { slug: 'notes/bracket-title', tag: 'q3' });

      for (const [slug, titleLine, mustContain] of [
        ['notes/colon-title', 'title: Re: budget for Q3', 'Budget approved'],
        ['notes/bracket-title', 'title: [Draft] Budget for Q3', '- q3'],
      ] as const) {
        const disk = readFileSync(join(root, `${slug}.md`), 'utf8');
        expect(disk).toContain(mustContain);
        expect(disk).toContain(titleLine);
        assertRawValuesIntact(disk);
        assertPureEol(disk, eol);
      }
    }, {
      ...brainOpts(),
      setup: ({ root }) => {
        mkdirSync(join(root, 'notes'), { recursive: true });
        writeFileSync(join(root, 'notes/colon-title.md'), richFrontmatter('Re: budget for Q3', [], eol) + `Initial colon note.${eol}`);
        writeFileSync(join(root, 'notes/bracket-title.md'), richFrontmatter('[Draft] Budget for Q3', [], eol) + `Initial bracket note.${eol}`);
        durableGitRepo(root, ['notes/colon-title.md', 'notes/bracket-title.md']);
      },
    }), 180_000);

    test(`all COO save routes (put_page, put_pages, upload, capture, edit_page) preserve raw properties and EOL (${label})`, () => managedBrain(async ({ engine, ctx, root }) => {
      expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
      const routes = ['put-one', 'put-batch', 'upload-one', 'capture-one', 'edit-one'] as const;

      // 1. put_page after reading canonical content via get_page include_content:true
      const gotPut = await operationsByName.get_page!.handler(ctx, { slug: 'notes/put-one', include_content: true }) as { content: string; revision: string };
      await call(ctx, 'put_page', {
        slug: 'notes/put-one',
        content: gotPut.content.replace('Original word.', 'Updated via put_page.'),
        expected_revision: gotPut.revision,
      });

      // 2. put_pages batch edit
      const gotBatch = await operationsByName.get_page!.handler(ctx, { slug: 'notes/put-batch', include_content: true }) as { content: string; revision: string };
      await operationsByName.put_pages!.handler(ctx, {
        request_id: randomUUID(),
        wait_ms: 30_000,
        pages: [{
          slug: 'notes/put-batch',
          content: gotBatch.content.replace('Original word.', 'Updated via put_pages.'),
          expected_revision: gotBatch.revision,
        }],
      });

      // 3. staged upload (begin_page_upload -> upload_page_part -> commit_page_upload)
      const gotUpload = await operationsByName.get_page!.handler(ctx, { slug: 'notes/upload-one', include_content: true }) as { content: string; revision: string };
      const uploadBody = gotUpload.content.replace('Original word.', 'Updated via upload.');
      const uploadBytes = Buffer.byteLength(uploadBody, 'utf8');
      const uploadSha = createHash('sha256').update(uploadBody, 'utf8').digest('hex');
      const began = await operationsByName.begin_page_upload!.handler(ctx, {
        slug: 'notes/upload-one',
        mode: 'replace',
        total_bytes: uploadBytes,
        sha256: uploadSha,
        expected_revision: gotUpload.revision,
        request_id: randomUUID(),
      }) as { upload_id: string };
      await operationsByName.upload_page_part!.handler(ctx, { upload_id: began.upload_id, part: 0, text: uploadBody, part_sha256: uploadSha });
      await operationsByName.commit_page_upload!.handler(ctx, { upload_id: began.upload_id, wait_ms: 30_000 });

      // 4. capture edit
      const gotCapture = await operationsByName.get_page!.handler(ctx, { slug: 'notes/capture-one', include_content: true }) as { content: string; revision: string };
      await call(ctx, 'capture', {
        slug: 'notes/capture-one',
        content: gotCapture.content.replace('Original word.', 'Updated via capture.'),
        expected_revision: gotCapture.revision,
      });

      // 5. targeted edit_page
      const gotEdit = await operationsByName.get_page!.handler(ctx, { slug: 'notes/edit-one', include_content: true }) as { revision: string };
      await call(ctx, 'edit_page', {
        slug: 'notes/edit-one',
        edits: [{ old_text: 'Original word.', new_text: 'Updated via edit_page.' }],
        expected_revision: gotEdit.revision,
      });

      for (const name of routes) {
        const disk = readFileSync(join(root, `notes/${name}.md`), 'utf8');
        assertRawValuesIntact(disk);
        expect(disk).toContain('aliases: ["One", \'Two\']');
        assertPureEol(disk, eol);
      }
      expect(readFileSync(join(root, 'notes/put-one.md'), 'utf8')).toContain('Updated via put_page.');
      expect(readFileSync(join(root, 'notes/put-batch.md'), 'utf8')).toContain('Updated via put_pages.');
      expect(readFileSync(join(root, 'notes/upload-one.md'), 'utf8')).toContain('Updated via upload.');
      expect(readFileSync(join(root, 'notes/capture-one.md'), 'utf8')).toContain('Updated via capture.');
      expect(readFileSync(join(root, 'notes/edit-one.md'), 'utf8')).toContain('Updated via edit_page.');
    }, {
      ...brainOpts(),
      setup: ({ root }) => {
        mkdirSync(join(root, 'notes'), { recursive: true });
        const files: string[] = [];
        for (const name of ['put-one', 'put-batch', 'upload-one', 'capture-one', 'edit-one']) {
          const rel = `notes/${name}.md`;
          writeFileSync(join(root, rel), richFrontmatter(`Route ${name}`, ['aliases: ["One", \'Two\']'], eol) + `Original word.${eol}`);
          files.push(rel);
        }
        durableGitRepo(root, files);
      },
    }), 180_000);
  }

  test('mixed-version #8896 gate refuses unverified raw frontmatter writes while an older consumer lacks raw_frontmatter_unverified_1', () => managedBrain(async ({ engine, ctx, root }) => {
    expect(CONSUMER_CAPABILITIES).toContain('raw_frontmatter_unverified_1');
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const binding = (await getWorktreeBinding(engine, 'default'))!;
    const [wt] = await engine.executeRaw<{ owner_host_id: string }>('SELECT owner_host_id::text AS owner_host_id FROM persistence_worktrees WHERE id=$1::uuid', [binding.worktree_id]);
    await engine.executeRaw(
      `INSERT INTO persistence_consumers(host_id,pid,nonce,kind,mode,host_json_path,persistence_home,version,segment_reader,capabilities)
       VALUES($1::uuid,424242,'old-consumer','serve','full','/tmp/host.json','/tmp/p','0.60.880.0',true,ARRAY['head_pin_1']::text[])`,
      [wt!.owner_host_id],
    );
    const alicePath = join(root, 'people/alice-example.md');
    const beforeUncommitted = richFrontmatter('Alice Example', ['# uncommitted local comment'], '\n') + 'Alice Example works at Acme Example.\n';
    writeFileSync(alicePath, beforeUncommitted);
    const refused = await call(ctx, 'remember', { entity: 'people/alice-example', fact: 'Blocked under old consumer', provenance: 'test', visibility: 'world' }).catch(e => e as { code?: string; writeError?: string; message?: string });
    expect(refused.writeError).toBe('writer_not_quiesced');
    expect(refused.message).toContain('writer_not_quiesced');
    expect(readFileSync(alicePath, 'utf8')).toBe(beforeUncommitted);
    // Committed raw frontmatter (addsOnlyPageWrite=true) still succeeds even with the old consumer present.
    const bobRes = await call(ctx, 'remember', { entity: 'people/bob-example', fact: 'Allowed for committed frontmatter', provenance: 'test', visibility: 'world' });
    expect(bobRes).toMatchObject({ state: 'committed', status: 'inserted' });
    // Settle bob's ordinary verified Git effect before checking alice's unverified version 3 effect so bob's retry after a publication_pending yield cannot race with claimCoalescedGitEffects.
    await settleManagedGitEffects(engine);
    // Once the live consumer advertises raw_frontmatter_unverified_1, uncommitted raw frontmatter writes succeed.
    await engine.executeRaw(
      `UPDATE persistence_consumers SET capabilities=ARRAY['head_pin_1','raw_frontmatter_unverified_1']::text[] WHERE host_id=$1::uuid AND nonce='old-consumer'`,
      [wt!.owner_host_id],
    );
    const allowed = await call(ctx, 'remember', { entity: 'people/alice-example', fact: 'Allowed after upgrade', provenance: 'test', visibility: 'world' });
    expect(allowed).toMatchObject({ state: 'committed', status: 'inserted' });
    const queued = await engine.executeRaw<{ id: string; unverified: string | null; version: string | null; data: Record<string, unknown> }>(
      `SELECT id::text AS id, data->>'unverified_raw_frontmatter' AS unverified, data->>'version' AS version, data FROM persistence_effects WHERE source_id='default' AND kind='git' AND data->>'relative_path'='people/alice-example.md' ORDER BY id DESC LIMIT 1`,
    );
    expect(queued[0]?.unverified).toBe('true');
    // Lifetime-safe mixed-version guard: queued unverified single-file Git effect carries version=3 so any older worker starting later
    // excludes it from coalesced batches (NOT data ? 'version') and fails closed in targetedWithdrawalEffect (version !== 2) before touching Git.
    expect(queued[0]?.version).toBe('3');
    expect(singleFileGitEffect({ kind: 'git', data: queued[0]!.data } as never)).toBe(false);
    expect(await claimCoalescedGitEffects(engine, localHostId(), binding.worktree_id, 10)).toEqual([]);
    // New worker still claims and commits it unverified (no verified:true in commit ledger).
    await settleManagedGitEffects(engine);
    resetLedgerCacheForTests();
    const aliceCommit = git(root, 'log', '-n', '1', '--format=%H', '--', 'people/alice-example.md').trim();
    const isCommit = (r: LedgerRecord): r is Extract<LedgerRecord, { e: 'commit' }> => r.e === 'commit';
    const aliceLedger = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === aliceCommit);
    expect(aliceLedger).toBeDefined();
    expect(aliceLedger?.verified).toBeUndefined();
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(join(root, 'people/alice-example.md'), richFrontmatter('Alice Example', [], '\n') + 'Alice Example works at Acme Example.\n');
      writeFileSync(join(root, 'people/bob-example.md'), richFrontmatter('Bob Example', [], '\n') + 'Bob Example works at Acme Example.\n');
      durableGitRepo(root, ['people/alice-example.md', 'people/bob-example.md']);
    },
  }), 180_000);

  test('unspliceable frontmatter edits refuse without overwriting raw YAML while multiline flow arrays splice cleanly', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    // 1. Merge-key file: true body-only write (remember) preserves verbatim; frontmatter edit refuses without overwriting disk.
    const mergePath = join(root, 'notes/merge-key.md');
    const beforeMerge = readFileSync(mergePath, 'utf8');
    expect(await call(ctx, 'remember', { entity: 'notes/merge-key', fact: 'Merge key body-only fact', provenance: 'test', visibility: 'world' })).toMatchObject({ state: 'committed', status: 'inserted' });
    const afterBodyWrite = readFileSync(mergePath, 'utf8');
    expect(afterBodyWrite).toContain('# keep merge comment');
    expect(afterBodyWrite).toContain('<<: *defaults');
    expect(afterBodyWrite).toContain('zip: 02134');
    expect(afterBodyWrite).toContain('Merge key body-only fact');
    const refused = await call(ctx, 'add_tag', { slug: 'notes/merge-key', tag: 'blocked' }).catch(e => e as { code?: string; writeError?: string });
    expect(refused.code).toBe('source_changed');
    expect(readFileSync(mergePath, 'utf8')).toBe(afterBodyWrite);
    expect(beforeMerge).toContain('<<: *defaults');
    // Unmanaged writePageThrough also refuses to overwrite an unspliceable frontmatter edit or unreadable prior file.
    if (classicPglite) {
      const classicRoot = mkdtempSync(join(tmpdir(), 'gbrain-13043-unspliceable-wt-'));
      try {
        mkdirSync(join(classicRoot, 'notes'), { recursive: true });
        const wtPath = join(classicRoot, 'notes/wt-merge.md');
        writeFileSync(wtPath, beforeMerge);
        await classicPglite.setConfig('sync.repo_path', classicRoot);
        await classicPglite.setConfig('sync.write_through', 'true');
        _resetWriteThroughCacheForTest();
        await classicPglite.putPage('notes/wt-merge', {
          type: 'note', title: 'Merge Key Note',
          compiled_truth: 'Updated body.', timeline: '',
          frontmatter: { defaults: { team: 'core' }, team: 'core', zip: 2134, status: 'changed' },
        }, { sourceId: 'default' });
        const wtRes = await writePageThrough(classicPglite, 'notes/wt-merge', { sourceId: 'default' });
        expect(wtRes.written).toBe(false);
        expect(wtRes.skipped).toBe('frontmatter_unspliceable');
        expect(readFileSync(wtPath, 'utf8')).toBe(beforeMerge);

        if (typeof process.getuid === 'function' && process.getuid() !== 0) {
          const unreadPath = join(classicRoot, 'notes/wt-unreadable.md');
          const rawWithComment = richFrontmatter('WT Unreadable', [], '\n') + 'Old body.\n';
          writeFileSync(unreadPath, rawWithComment);
          await classicPglite.putPage('notes/wt-unreadable', {
            type: 'note', title: 'WT Unreadable',
            compiled_truth: 'New body.', timeline: '',
            frontmatter: { zip: 2134 },
          }, { sourceId: 'default' });
          chmodSync(unreadPath, 0o000);
          try {
            const unreadableRes = await writePageThrough(classicPglite, 'notes/wt-unreadable', { sourceId: 'default' });
            expect(unreadableRes.written).toBe(false);
            expect(unreadableRes.skipped).toBe('frontmatter_head_unreadable');
          } finally {
            chmodSync(unreadPath, 0o600);
          }
          expect(readFileSync(unreadPath, 'utf8')).toBe(rawWithComment);
        }
      } finally {
        rmSync(classicRoot, { recursive: true, force: true });
      }
    }

    // 2. Multiline flow array with column-0 ] splices status edit cleanly while keeping comment and zip: 02134.
    const flowPath = join(root, 'notes/flow-array.md');
    const gotFlow = await operationsByName.get_page!.handler(ctx, { slug: 'notes/flow-array', include_content: true }) as { content: string; revision: string };
    await call(ctx, 'put_page', {
      slug: 'notes/flow-array',
      content: gotFlow.content.replace('status: draft', 'status: final'),
      expected_revision: gotFlow.revision,
    });
    const afterFlow = readFileSync(flowPath, 'utf8');
    expect(afterFlow).toContain('aliases: [\n  "One",\n  "Two"\n]\n');
    expect(afterFlow).toContain('# keep flow comment');
    expect(afterFlow).toContain('zip: 02134');
    expect(afterFlow).toContain('status: final');
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/merge-key.md'), [
        '---',
        '# keep merge comment',
        'defaults: &defaults',
        '  team: core',
        '<<: *defaults',
        'title: Merge Key Note',
        'type: note',
        'zip: 02134',
        '---',
        '',
        'Initial body.',
        '',
      ].join('\n'));
      writeFileSync(join(root, 'notes/flow-array.md'), [
        '---',
        'title: Flow Array Note',
        'type: note',
        'aliases: [',
        '  "One",',
        '  "Two"',
        ']',
        '# keep flow comment',
        'zip: 02134',
        'status: draft',
        '---',
        '',
        'Initial flow body.',
        '',
      ].join('\n'));
      durableGitRepo(root, ['notes/merge-key.md', 'notes/flow-array.md']);
    },
  }), 180_000);

  test('segmented >1 MiB CRLF page put_page followed by add_tag and remove_tag avoids false drift and preserves frontmatter + CRLF', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const slug = 'notes/segmented-crlf';
    const filePath = join(root, `${slug}.md`);
    const got = await operationsByName.get_page!.handler(ctx, { slug, include_content: true }) as { revision: string };
    // >1 MiB LF body promotes the page to segmented storage while preserving disk CRLF and raw frontmatter.
    const bigLine = 'Segmented CRLF line payload for drift parity verification 0123456789.\n';
    const bigBody = bigLine.repeat(16_000);
    expect(Buffer.byteLength(bigBody, 'utf8')).toBeGreaterThan(1_048_576);
    const putRes = await call(ctx, 'put_page', {
      slug,
      content: `---\ntype: note\ntitle: Segmented CRLF\nzip: 2134\n---\n\n${bigBody}`,
      expected_revision: got.revision,
    });
    expect(putRes).toMatchObject({ state: 'committed' });
    const afterPut = readFileSync(filePath, 'utf8');
    expect(afterPut).toContain('# keep: segmented crlf comment\r\n');
    expect(afterPut).toContain('zip: 02134\r\n');
    assertPureEol(afterPut, '\r\n');

    // Subsequent add_tag and remove_tag use the unread segmented path and must match cleanly without false drift.
    const addRes = await call(ctx, 'add_tag', { slug, tag: 'large-crlf' });
    expect(addRes).toMatchObject({ state: 'committed' });
    const afterAdd = readFileSync(filePath, 'utf8');
    expect(afterAdd).toContain('# keep: segmented crlf comment\r\n');
    expect(afterAdd).toContain('zip: 02134\r\n');
    expect(afterAdd).toContain('large-crlf');
    assertPureEol(afterAdd, '\r\n');

    const remRes = await call(ctx, 'remove_tag', { slug, tag: 'large-crlf' });
    expect(remRes).toMatchObject({ state: 'committed' });
    const afterRem = readFileSync(filePath, 'utf8');
    expect(afterRem).toContain('# keep: segmented crlf comment\r\n');
    expect(afterRem).toContain('zip: 02134\r\n');
    expect(afterRem).not.toContain('large-crlf');
    assertPureEol(afterRem, '\r\n');
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/segmented-crlf.md'), [
        '---',
        '# keep: segmented crlf comment',
        'title: Segmented CRLF',
        'type: note',
        'zip: 02134',
        '---',
        '',
        'Initial small body.',
        '',
      ].join('\r\n'));
      durableGitRepo(root, ['notes/segmented-crlf.md']);
    },
  }), 180_000);

  test('screenSyncImport published() callback does not throw page_body_segmented on unread >24 MiB base page', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'gbrain-13043-unread-sync-'));
    try {
      mkdirSync(join(scratch, 'notes'), { recursive: true });
      const pinned = '---\ntitle: Huge\ntype: note\n---\n\nPinned smaller body.\n';
      const working = '---\ntitle: Huge\ntype: note\n---\n\nLocal dirty edit.\n';
      writeFileSync(join(scratch, 'notes/huge.md'), working);
      const unreadPage: Record<string, unknown> = {
        id: 1, source_id: 'default', slug: 'notes/huge', type: 'note', title: 'Huge',
        frontmatter: {}, body_storage: 'segmented', body_bytes: 26 * 1024 * 1024,
      };
      Object.defineProperty(unreadPage, 'compiled_truth', { enumerable: true, get() { throw pageBodySegmentedError({ slug: 'notes/huge', source_id: 'default' }, 'test'); } });
      Object.defineProperty(unreadPage, 'timeline', { enumerable: true, get() { throw pageBodySegmentedError({ slug: 'notes/huge', source_id: 'default' }, 'test'); } });
      const base = { page: unreadPage, tags: [], revision: '1', withdrawals: [], globalPurges: null, globalWithdrawals: null };
      const workingHash = createHash('sha256').update(working, 'utf8').digest('hex');
      const screened = screenSyncImport({
        content: pinned,
        slug: 'notes/huge',
        sourcePath: 'notes/huge.md',
        root: scratch,
        path: 'notes/huge.md',
        rawHash: workingHash,
        lineEndingOnly: false,
        renamed: false,
        snapshot: base as never,
        base: base as never,
      });
      expect(screened.newerWorkingTree).toBe(true);
      expect(screened.screen.status).toBe('importable');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('mixed Git effect batch isolates unverified raw frontmatter commits from verified page writes with signed body links', async () => {
    const signedUrl = `https://downloads.example.invalid/report.pdf?X-Amz-Credential=${'AKIA' + 'M4KP' + '00' + 'Z8R2T6N1Q5'}%2F20260301&X-Amz-Expires=600`;
    expect(scanText(signedUrl).map(f => f.pattern)).toEqual(['aws_access_key']);
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13043-mixed-batch-')));
    const remoteDir = join(scratch, 'remote.git');
    try {
      mkdirSync(remoteDir);
      git(remoteDir, 'init', '-q', '--bare', '-b', 'main');
      await withEnv({
        GBRAIN_SECRETS_ON_PUSH: 'refuse',
        GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
        GBRAIN_AUDIT_DIR: join(scratch, 'audit'),
      }, () => managedBrain(async ({ engine, ctx, root }) => {
        expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
        // Page A gets a harmless uncommitted YAML comment; Page B stays committed and receives a signed link in its body.
        const pageAPath = join(root, 'people/comment-a.md');
        writeFileSync(pageAPath, richFrontmatter('Comment A', ['# harmless uncommitted note'], '\n') + 'Comment A initial body.\n');
        await call(ctx, 'remember', { entity: 'people/comment-a', fact: 'Comment A prefers dark roast', provenance: 'test', visibility: 'world' });
        await call(ctx, 'append_page', { slug: 'people/signed-b', text: `Download link: ${signedUrl}` });
        // Drain both queued Git effects together in one worker batch.
        await settleManagedGitEffects(engine);
        resetLedgerCacheForTests();
        const commitA = git(root, 'log', '-n', '1', '--format=%H', '--', 'people/comment-a.md').trim();
        const commitB = git(root, 'log', '-n', '1', '--format=%H', '--', 'people/signed-b.md').trim();
        expect(commitA).not.toBe(commitB);
        const isCommit = (r: LedgerRecord): r is Extract<LedgerRecord, { e: 'commit' }> => r.e === 'commit';
        const ledger = readLedger(join(root, '.git'));
        const entryA = ledger.find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === commitA);
        const entryB = ledger.find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === commitB);
        expect(entryA).toBeDefined();
        expect(entryA?.verified).toBeUndefined();
        expect(entryB?.verified).toBe(true);
        expect(git(remoteDir, 'show', 'main:people/signed-b.md')).toContain(signedUrl);
        expect(git(remoteDir, 'show', 'main:people/comment-a.md')).toContain('# harmless uncommitted note');
      }, {
        ...brainOpts(),
        setup: ({ root }) => {
          mkdirSync(join(root, 'people'), { recursive: true });
          writeFileSync(join(root, 'people/comment-a.md'), richFrontmatter('Comment A', [], '\n') + 'Comment A initial body.\n');
          writeFileSync(join(root, 'people/signed-b.md'), richFrontmatter('Signed B', [], '\n') + 'Signed B initial body.\n');
          durableGitRepo(root, ['people/comment-a.md', 'people/signed-b.md']);
          git(root, 'branch', '-M', 'main');
          git(root, 'remote', 'add', 'origin', remoteDir);
          git(root, 'push', '-q', '-u', 'origin', 'main');
        },
      }));
    } finally {
      resetLedgerCacheForTests();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 180_000);

  test('labelEditFile marks uncommitted raw frontmatter unverified and clears once committed', () => managedBrain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const binding = (await getWorktreeBinding(engine, 'default'))!;
    const snap = (await engine.readPageSnapshot('notes/labeled', { sourceId: 'default' }))!;
    const rendered = `---\ntype: note\ntitle: Labeled\naccess_label: team\n---\n\nBody.\n`;
    const filePath = join(root, 'notes/labeled.md');
    // Uncommitted comment -> unverifiedRawFrontmatter must be true.
    writeFileSync(filePath, '---\n# uncommitted secret check\ntitle: Labeled\ntype: note\n---\n\nBody.\n');
    const unverifiedTarget = await prepareFileTarget(
      engine,
      { source_id: 'default', worktree_id: binding.worktree_id, slug: 'notes/labeled' },
      snap,
      rendered,
      undefined,
      { labelEdit: { set: { access_label: 'team' }, remove: [] } },
    );
    expect(unverifiedTarget?.unverifiedRawFrontmatter).toBe(true);
    // Once committed in HEAD, addsOnlyPageWrite clears unverifiedRawFrontmatter.
    commitAll(root, 'commit comment');
    const verifiedTarget = await prepareFileTarget(
      engine,
      { source_id: 'default', worktree_id: binding.worktree_id, slug: 'notes/labeled' },
      snap,
      rendered,
      undefined,
      { labelEdit: { set: { access_label: 'team' }, remove: [] } },
    );
    expect(verifiedTarget?.unverifiedRawFrontmatter).toBeUndefined();
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/labeled.md'), '---\ntitle: Labeled\ntype: note\n---\n\nBody.\n');
      durableGitRepo(root, ['notes/labeled.md']);
    },
  }), 180_000);

  test('quoted-prefix non-strict titles and non-strict merge-key YAML preserve raw frontmatter on body writes and refuse tag edits', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    // 1. Quoted-prefix title: add_timeline_entry preserves comments & raw scalars; add_tag refuses without overwriting disk.
    const quotedPath = join(root, 'notes/quoted-prefix.md');
    expect(await call(ctx, 'add_timeline_entry', { slug: 'notes/quoted-prefix', date: '2026-12-22', summary: 'Timeline update' })).toMatchObject({ state: 'committed' });
    const afterQuoted = readFileSync(quotedPath, 'utf8');
    expect(afterQuoted).toContain('# keep quoted comment');
    expect(afterQuoted).toContain('title: "Attention" is all you need');
    expect(afterQuoted).toContain('zip: 02134');
    expect(afterQuoted).toContain('version: 1.10');
    expect(afterQuoted).toContain('id_big: 1234567890123456789');
    expect(afterQuoted).toContain('Timeline update');
    const refusedQuoted = await call(ctx, 'add_tag', { slug: 'notes/quoted-prefix', tag: 'blocked' }).catch(e => e as { code?: string });
    expect(refusedQuoted.code).toBe('source_changed');
    expect(readFileSync(quotedPath, 'utf8')).toBe(afterQuoted);

    // 2. Non-strict YAML + merge keys: remember preserves comments & raw scalars; add_tag refuses without overwriting disk.
    const mergePath = join(root, 'notes/nonstrict-merge.md');
    expect(await call(ctx, 'remember', { entity: 'notes/nonstrict-merge', fact: 'Non-strict merge fact', provenance: 'test', visibility: 'world' })).toMatchObject({ state: 'committed', status: 'inserted' });
    const afterMerge = readFileSync(mergePath, 'utf8');
    expect(afterMerge).toContain('# keep me');
    expect(afterMerge).toContain('summary: example: unquoted');
    expect(afterMerge).toContain('<<: *defaults');
    expect(afterMerge).toContain('zip: 02134');
    expect(afterMerge).toContain('Non-strict merge fact');
    const refusedMerge = await call(ctx, 'add_tag', { slug: 'notes/nonstrict-merge', tag: 'blocked' }).catch(e => e as { code?: string });
    expect(refusedMerge.code).toBe('source_changed');
    expect(readFileSync(mergePath, 'utf8')).toBe(afterMerge);
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/quoted-prefix.md'), [
        '---',
        '# keep quoted comment',
        'title: "Attention" is all you need',
        'type: note',
        'zip: 02134',
        'version: 1.10',
        'id_big: 1234567890123456789',
        '---',
        '',
        'Paper notes.',
        '',
      ].join('\n'));
      writeFileSync(join(root, 'notes/nonstrict-merge.md'), [
        '---',
        '# keep me',
        'title: Merge Non Strict',
        'type: note',
        'summary: example: unquoted',
        'defaults: &defaults',
        '  env: prod',
        '<<: *defaults',
        'zip: 02134',
        '---',
        '',
        'Initial note.',
        '',
      ].join('\n'));
      durableGitRepo(root, ['notes/quoted-prefix.md', 'notes/nonstrict-merge.md']);
    },
  }), 180_000);

  test('segmented >1 MiB purge_fact withdrawal mirror preserves raw YAML/CRLF and keeps uncommitted raw frontmatter scanned (#8896)', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const segPath = join(root, 'notes/segmented-purge.md');
    expect(await call(ctx, 'remember', { entity: 'notes/segmented-purge', fact: 'Sensitive segmented door code 9912', provenance: 'test', visibility: 'world' })).toMatchObject({ state: 'committed', status: 'inserted' });
    await settleManagedGitEffects(engine);
    const withUncommitted = readFileSync(segPath, 'utf8').replace('# keep: segmented purge comment', '# keep: segmented purge comment\r\n# uncommitted comment before purge');
    writeFileSync(segPath, withUncommitted);

    const [factRow] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM facts WHERE source_id = 'default' AND fact = 'Sensitive segmented door code 9912' AND expired_at IS NULL ORDER BY id LIMIT 1`,
    );
    expect(factRow).toBeDefined();
    const dry = await call(ctx, 'purge_fact', { id: Number(factRow!.id), dry_run: true }) as { confirm_token: string; expected_revision: string };
    const purged = await call(ctx, 'purge_fact', { id: Number(factRow!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
    expect(purged).toMatchObject({ state: 'committed' });
    await settleManagedGitEffects(engine);

    const afterPurge = readFileSync(segPath, 'utf8');
    expect(afterPurge).not.toContain('Sensitive segmented door code 9912');
    expect(afterPurge).toContain('# keep: segmented purge comment\r\n');
    expect(afterPurge).toContain('# uncommitted comment before purge\r\n');
    expect(afterPurge).toContain('zip: 02134\r\n');
    expect(afterPurge).toContain('version: 1.10\r\n');
    expect(afterPurge).toContain('id_big: 1234567890123456789\r\n');
    expect(afterPurge).not.toMatch(/(?<!\r)\n/);

    resetLedgerCacheForTests();
    const purgeCommit = git(root, 'log', '-n', '1', '--format=%H', '--', 'notes/segmented-purge.md').trim();
    const isCommit = (r: LedgerRecord): r is Extract<LedgerRecord, { e: 'commit' }> => r.e === 'commit';
    const entry = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === purgeCommit);
    expect(entry).toBeDefined();
    expect(entry?.verified).toBeUndefined();
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const head = [
        '---',
        '# keep: segmented purge comment',
        'title: Segmented Purge',
        'type: note',
        'zip: 02134',
        'version: 1.10',
        'id_big: 1234567890123456789',
        '---',
        '',
      ].join('\r\n');
      const body = ('Segmented purge body line with enough payload to cross 1 MiB.\r\n').repeat(19_000);
      writeFileSync(join(root, 'notes/segmented-purge.md'), head + body);
      durableGitRepo(root, ['notes/segmented-purge.md']);
    },
  }), 180_000);

  test('classic unmanaged writePageThrough preserves raw YAML and CRLF on segmented >1 MiB pages', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-13043-wt-seg-'));
    const engine = backend === 'postgres' ? (await pgTemplate!.clone()) : { engine: classicPglite!, close: async () => {} };
    try {
      _resetWriteThroughCacheForTest();
      await engine.engine.setConfig('sync.repo_path', tmp);
      mkdirSync(join(tmp, 'notes'), { recursive: true });
      const slug = 'notes/classic-seg-crlf';
      const filePath = join(tmp, `${slug}.md`);
      const head = [
        '---',
        '# keep classic segmented comment',
        'title: Classic Segmented',
        'type: note',
        'zip: 02134',
        'version: 1.10',
        '---',
        '',
      ].join('\r\n');
      const body = ('Classic segmented line crossing the one megabyte threshold cleanly.\r\n').repeat(18_000);
      writeFileSync(filePath, head + body);
      await importFromContent(engine.engine, slug, head + body, { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
      const beforePage = await engine.engine.getPage(slug, { sourceId: 'default' });
      expect(beforePage?.body_storage).toBe('segmented');
      const updatedBody = ('Classic segmented updated line crossing one megabyte cleanly.\n').repeat(18_000);
      await importFromContent(engine.engine, slug, `---\ntitle: Classic Segmented\ntype: note\nzip: 2134\nversion: 1.1\n---\n\n${updatedBody}`, { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
      const res = await writePageThrough(engine.engine, slug, { sourceId: 'default' });
      expect(res.written).toBe(true);
      const after = readFileSync(filePath, 'utf8');
      expect(after).toContain('# keep classic segmented comment\r\n');
      expect(after).toContain('zip: 02134\r\n');
      expect(after).toContain('version: 1.10\r\n');
      expect(after).toContain('Classic segmented updated line crossing one megabyte cleanly.\r\n');
      expect(after).not.toMatch(/(?<!\r)\n/);
    } finally {
      await engine.close();
      _resetWriteThroughCacheForTest();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  test('mixed-version #8896 withdrawal gate refuses pre-upgrade consumers and upgrades sibling Git effects to version 4 on purge_fact and withdrawal', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const purgePath = join(root, 'notes/purge-mv.md');
    const cleanPath = join(root, 'notes/purge-clean.md');
    const withdrawPath = join(root, 'notes/withdraw-mv.md');
    expect(await call(ctx, 'remember', { entity: 'notes/purge-mv', fact: 'Secret purge code 4411', provenance: 'test', visibility: 'world' })).toMatchObject({ state: 'committed', status: 'inserted' });
    expect(await call(ctx, 'remember', { entity: 'notes/purge-clean', fact: 'Clean purge code 5522', provenance: 'test', visibility: 'world' })).toMatchObject({ state: 'committed', status: 'inserted' });
    expect(await call(ctx, 'remember', { entity: 'notes/withdraw-mv', fact: 'Withdrawn fact code 6633', provenance: 'test', visibility: 'world' })).toMatchObject({ state: 'committed', status: 'inserted' });
    await settleManagedGitEffects(engine);

    // Inject uncommitted YAML comments on purge-mv and withdraw-mv; keep purge-clean committed.
    const purgeUncommitted = readFileSync(purgePath, 'utf8').replace('# keep: purge mv', '# keep: purge mv\n# uncommitted purge comment');
    writeFileSync(purgePath, purgeUncommitted);
    const withdrawUncommitted = readFileSync(withdrawPath, 'utf8').replace('# keep: withdraw mv', '# keep: withdraw mv\n# uncommitted withdraw comment');
    writeFileSync(withdrawPath, withdrawUncommitted);
    expect(readFileSync(cleanPath, 'utf8')).toContain('# keep: purge clean');

    const binding = (await getWorktreeBinding(engine, 'default'))!;
    const [wt] = await engine.executeRaw<{ owner_host_id: string }>('SELECT owner_host_id::text AS owner_host_id FROM persistence_worktrees WHERE id=$1::uuid', [binding.worktree_id]);
    await engine.executeRaw(
      `INSERT INTO persistence_consumers(host_id,pid,nonce,kind,mode,host_json_path,persistence_home,version,segment_reader,capabilities)
       VALUES($1::uuid,434343,'old-withdrawal-consumer','serve','full','/tmp/host.json','/tmp/p','0.60.880.0',true,ARRAY['head_pin_1']::text[])`,
      [wt!.owner_host_id],
    );

    // 1. purge_fact on uncommitted raw frontmatter: mirror must refuse under old consumer without writing disk or recording published_files.
    const [purgeFact] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM facts WHERE source_id='default' AND fact='Secret purge code 4411' AND expired_at IS NULL ORDER BY id LIMIT 1`,
    );
    const dry = await call(ctx, 'purge_fact', { id: Number(purgeFact!.id), dry_run: true }) as { confirm_token: string; expected_revision: string };
    const purgeReqId = randomUUID();
    expect(await call(ctx, 'purge_fact', { id: Number(purgeFact!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: purgeReqId })).toMatchObject({ state: 'committed' });
    const [purgeRow] = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id=$1', [purgeReqId]);
    expect(purgeRow).toBeDefined();
    let mirrorBlocked: { state: string; attempts: number; error_code: string | null; published: unknown } | undefined;
    for (let i = 0; i < 40; i++) {
      await runPersistenceEffects(engine, ctx.config, { hostId: localHostId(), limit: 20 });
      [mirrorBlocked] = await engine.executeRaw<{ state: string; attempts: number; error_code: string | null; published: unknown }>(
        `SELECT state, attempts, error_code, data->'published_files' AS published FROM persistence_effects WHERE request_id=$1::uuid AND kind='withdrawal-mirror'`,
        [purgeRow!.id],
      );
      if (mirrorBlocked?.state === 'queued' && mirrorBlocked.error_code === 'writer_not_quiesced') break;
      await Bun.sleep(50);
    }
    expect(readFileSync(purgePath, 'utf8')).toBe(purgeUncommitted);
    expect(mirrorBlocked).toMatchObject({ state: 'queued', error_code: 'writer_not_quiesced', published: null });
    expect(mirrorBlocked?.published).toBeNull();

    // 2. Upgrade consumer capability; mirror now upgrades sibling git effect to version 4 + unverified_slugs BEFORE publishing disk.
    await engine.executeRaw(
      `UPDATE persistence_consumers SET capabilities=ARRAY['head_pin_1','raw_frontmatter_unverified_1']::text[] WHERE host_id=$1::uuid AND nonce='old-withdrawal-consumer'`,
      [wt!.owner_host_id],
    );
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw(`UPDATE persistence_effects SET next_attempt_at=now()-interval '1 second' WHERE request_id=$1::uuid`, [purgeRow!.id]);
    });
    // Settle mirror + git: mirror upgrades sibling git effect to version 4 + unverified_slugs before publishing disk, then new worker commits unverified.
    await settleManagedGitEffects(engine);
    const [gitUpgraded] = await engine.executeRaw<{ version: string | null; unverified: string | null; slugs: string[] | null }>(
      `SELECT data->>'version' AS version, data->>'unverified_raw_frontmatter' AS unverified, data->'unverified_slugs' AS slugs FROM persistence_effects WHERE request_id=$1::uuid AND kind='git'`,
      [purgeRow!.id],
    );
    expect(gitUpgraded?.version).toBe('4');
    expect(gitUpgraded?.unverified).toBe('true');
    expect(gitUpgraded?.slugs).toEqual(['notes/purge-mv']);
    const purgeAfter = readFileSync(purgePath, 'utf8');
    expect(purgeAfter).not.toContain('Secret purge code 4411');
    expect(purgeAfter).toContain('# keep: purge mv\n');
    expect(purgeAfter).toContain('# uncommitted purge comment\n');
    expect(purgeAfter).toContain('zip: 02134\n');
    resetLedgerCacheForTests();
    const isCommit = (r: LedgerRecord): r is Extract<LedgerRecord, { e: 'commit' }> => r.e === 'commit';
    const purgeCommit = git(root, 'log', '-n', '1', '--format=%H', '--', 'notes/purge-mv.md').trim();
    const purgeLedger = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === purgeCommit);
    expect(purgeLedger).toBeDefined();
    expect(purgeLedger?.verified).toBeUndefined();

    // 3. Committed raw frontmatter purge_fact keeps sibling git effect at version 2 and commits verified:true.
    const [cleanFact] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM facts WHERE source_id='default' AND fact='Clean purge code 5522' AND expired_at IS NULL ORDER BY id LIMIT 1`,
    );
    const cleanDry = await call(ctx, 'purge_fact', { id: Number(cleanFact!.id), dry_run: true }) as { confirm_token: string; expected_revision: string };
    const cleanReqId = randomUUID();
    expect(await call(ctx, 'purge_fact', { id: Number(cleanFact!.id), confirm: cleanDry.confirm_token, expected_revision: cleanDry.expected_revision, request_id: cleanReqId })).toMatchObject({ state: 'committed' });
    const [cleanRow] = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id=$1', [cleanReqId]);
    await settleManagedGitEffects(engine);
    const [cleanGit] = await engine.executeRaw<{ version: string | null }>(
      `SELECT data->>'version' AS version FROM persistence_effects WHERE request_id=$1::uuid AND kind='git'`,
      [cleanRow!.id],
    );
    expect(cleanGit?.version).toBe('2');
    resetLedgerCacheForTests();
    const cleanCommit = git(root, 'log', '-n', '1', '--format=%H', '--', 'notes/purge-clean.md').trim();
    const cleanLedger = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === cleanCommit);
    expect(cleanLedger?.verified).toBe(true);

    // 4. recordFactWithdrawal (withdrawal.ts version 2 path) also upgrades its sibling git effect to version 4 on uncommitted raw frontmatter.
    const [withdrawFact] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM facts WHERE source_id='default' AND fact='Withdrawn fact code 6633' AND expired_at IS NULL ORDER BY id LIMIT 1`,
    );
    const withdrawReqId = randomUUID();
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw(
        `INSERT INTO persistence_requests(id,request_id,operation,source_id,source_incarnation,slug,worktree_id,state,principal_kind,principal_id,digest,intent,authority,intent_bytes,terminal_reservation)
         SELECT $1::uuid,$1::uuid,'forget',s.id,s.incarnation,'notes/withdraw-mv',$2::uuid,'committed','local_cli','test','withdraw-mv-digest','{}'::jsonb,'{"remote":false}'::jsonb,2,0
         FROM sources s WHERE s.id='default'`,
        [withdrawReqId, binding.worktree_id],
      );
      await withCoordinatedWrite(tx, ['default'], async () => {
        await recordFactWithdrawal(tx, Number(withdrawFact!.id), 'default', false, { requestId: withdrawReqId });
      }, { requestId: withdrawReqId, principal: { kind: 'local_cli', id: 'test' } });
    });
    await settleManagedGitEffects(engine);
    const [withdrawGit] = await engine.executeRaw<{ version: string | null; slugs: string[] | null }>(
      `SELECT data->>'version' AS version, data->'unverified_slugs' AS slugs FROM persistence_effects WHERE request_id=$1::uuid AND kind='git'`,
      [withdrawReqId],
    );
    expect(withdrawGit?.version).toBe('4');
    expect(withdrawGit?.slugs).toEqual(['notes/withdraw-mv']);
    resetLedgerCacheForTests();
    const withdrawCommit = git(root, 'log', '-n', '1', '--format=%H', '--', 'notes/withdraw-mv.md').trim();
    const withdrawLedger = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === withdrawCommit);
    expect(withdrawLedger).toBeDefined();
    expect(withdrawLedger?.verified).toBeUndefined();
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      for (const [name, comment, title] of [
        ['notes/purge-mv.md', '# keep: purge mv', 'Purge MV'],
        ['notes/purge-clean.md', '# keep: purge clean', 'Purge Clean'],
        ['notes/withdraw-mv.md', '# keep: withdraw mv', 'Withdraw MV'],
      ]) {
        writeFileSync(join(root, name), ['---', comment, `title: ${title}`, 'type: note', 'zip: 02134', '---', '', 'Seed body.', ''].join('\n'));
      }
      durableGitRepo(root, ['notes/purge-mv.md', 'notes/purge-clean.md', 'notes/withdraw-mv.md']);
    },
  }), 180_000);

  test('strict canonical Git crash recovery replays preserved streamed segmented add_tag and append_page cleanly', () => managedBrain(async ({ engine, ctx, root }) => {
    await engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const segPath = join(root, 'notes/seg-strict.md');
    expect((await engine.getPage('notes/seg-strict', { sourceId: 'default' }))?.body_storage).toBe('segmented');

    // 1. Segmented add_tag crashes after strict Git door commit and replays cleanly against the preserved streamed commit.
    const tagReqId = randomUUID();
    let tagCrashHead = '';
    installFaultHook(async (point, detail) => {
      if (point === 'publication:before_commit' && detail.requestId === tagReqId && !tagCrashHead) {
        tagCrashHead = git(root, 'rev-parse', 'HEAD').trim();
        throw Object.assign(new Error('simulated crash after strict segmented tag door commit'), { code: 'CONNECTION_CLOSED' });
      }
    });
    try {
      expect(await call(ctx, 'add_tag', { slug: 'notes/seg-strict', tag: 'urgent', request_id: tagReqId })).toMatchObject({ state: 'committed' });
    } finally { installFaultHook(undefined); }
    expect(tagCrashHead).not.toBe('');
    expect(git(root, 'rev-parse', 'HEAD').trim()).toBe(tagCrashHead);
    expect(await engine.getTags('notes/seg-strict', { sourceId: 'default' })).toContain('urgent');
    const afterTag = readFileSync(segPath, 'utf8');
    expect(afterTag).toContain('# keep strict segmented comment\r\n');
    expect(afterTag).toContain('zip: 02134\r\n');
    expect(afterTag).toContain('version: 1.10\r\n');
    expect(afterTag).not.toMatch(/(?<!\r)\n/);

    // 2. Segmented append_page crashes after strict Git door commit and replays cleanly against the preserved streamed commit.
    const appendReqId = randomUUID();
    let appendCrashHead = '';
    installFaultHook(async (point, detail) => {
      if (point === 'publication:before_commit' && detail.requestId === appendReqId && !appendCrashHead) {
        appendCrashHead = git(root, 'rev-parse', 'HEAD').trim();
        throw Object.assign(new Error('simulated crash after strict segmented append door commit'), { code: 'CONNECTION_CLOSED' });
      }
    });
    try {
      expect(await call(ctx, 'append_page', { slug: 'notes/seg-strict', text: 'Strict segmented appended line.', request_id: appendReqId })).toMatchObject({ receipt: { state: 'committed' } });
    } finally { installFaultHook(undefined); }
    expect(appendCrashHead).not.toBe('');
    expect(git(root, 'rev-parse', 'HEAD').trim()).toBe(appendCrashHead);
    const afterAppend = readFileSync(segPath, 'utf8');
    expect(afterAppend).toContain('# keep strict segmented comment\r\n');
    expect(afterAppend).toContain('zip: 02134\r\n');
    expect(afterAppend).toContain('Strict segmented appended line.\r\n');
    expect(afterAppend).not.toMatch(/(?<!\r)\n/);
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const head = ['---', '# keep strict segmented comment', 'title: Seg Strict', 'type: note', 'zip: 02134', 'version: 1.10', '---', ''].join('\r\n');
      const body = ('Strict segmented payload line crossing one megabyte cleanly.\r\n').repeat(19_000);
      writeFileSync(join(root, 'notes/seg-strict.md'), head + body);
      durableGitRepo(root, ['notes/seg-strict.md']);
    },
  }), 180_000);

  test('streamed append_page on title-less comment-only segmented page preserves stored filename title when appending an H1', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const logPath = join(root, 'notes/reading-log.md');
    const initialPage = await engine.getPage('notes/reading-log', { sourceId: 'default' });
    expect(initialPage?.body_storage).toBe('segmented');
    expect(initialPage?.title).toBe('Reading Log');

    expect(await call(ctx, 'append_page', { slug: 'notes/reading-log', text: '\n# Later heading\nAppended reading notes.' })).toMatchObject({ receipt: { state: 'committed' } });
    const after = readFileSync(logPath, 'utf8');
    expect(after).toContain('# keep reading log comment\n');
    expect(after).toContain('title: Reading Log\n');
    expect(after).toContain('# Later heading\n');
    expect(parseMarkdown(after, 'notes/reading-log').title).toBe('Reading Log');
    // Subsequent targeted write sees zero drift.
    expect(await call(ctx, 'add_tag', { slug: 'notes/reading-log', tag: 'books' })).toMatchObject({ state: 'committed' });
    expect(readFileSync(logPath, 'utf8')).toContain('# keep reading log comment\n');
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const head = '---\n# keep reading log comment\n---\n\n';
      const body = ('Reading log body line without any H1 heading crossing one megabyte.\n').repeat(18_000);
      writeFileSync(join(root, 'notes/reading-log.md'), head + body);
      durableGitRepo(root, ['notes/reading-log.md']);
    },
  }), 180_000);

  test('managed put_page with caller-supplied ingested_via preserves exact contentHash and never bypasses page purge tombstones', () => managedBrain(async ({ engine, ctx }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const slug = 'notes/purge-hash-check';
    const baseContent = '---\ntype: note\ntitle: Purge Hash Check\n---\n\nOwner purged secret body.\n';
    expect(await call(ctx, 'put_page', { slug, content: baseContent })).toMatchObject({ state: 'committed' });
    const created = await engine.readPageSnapshot(slug, { sourceId: 'default' });
    expect(created).not.toBeNull();
    const originalHash = created!.page.content_hash;

    // Owner purges the page, recording its exact content_hash tombstone.
    expect(await call(ctx, 'delete_page', { slug, purge: true, expected_revision: created!.revision })).toMatchObject({ state: 'committed', status: 'purged' });
    const tombstones = await engine.executeRaw<{ content_hash: string }>('SELECT content_hash FROM page_purges WHERE source_id=$1 AND content_hash=$2', ['default', originalHash]);
    expect(tombstones.length).toBe(1);

    // Retrying put_page with identical content + caller-supplied ingested_via must compute the exact same hash and refuse as purged_content.
    const withIngestedVia = '---\ntype: note\ntitle: Purge Hash Check\ningested_via: put_page\n---\n\nOwner purged secret body.\n';
    const refused = await call(ctx, 'put_page', { slug, content: withIngestedVia }).catch(e => e as { code?: string; message?: string });
    expect(refused.code).toBe('purged_content');
    expect(await engine.getPage(slug, { sourceId: 'default' })).toBeNull();
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/seed.md'), '---\ntype: note\ntitle: Seed\n---\n\nSeed.\n');
      durableGitRepo(root, ['notes/seed.md']);
    },
  }), 180_000);

  test('legacy pre-v155 source_scan withdrawal Git sibling upgrades cleanly to version 4 with uncommitted raw frontmatter in durable and non-durable repos', async () => {
    const runScenario = (durable: boolean) => managedBrain(async ({ engine, ctx, root }) => {
      expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
      expect(await call(ctx, 'remember', { entity: 'notes/legacy-w', fact: 'Legacy withdrawal claim stays removable', provenance: 'test', visibility: 'world' })).toMatchObject({ state: 'committed', status: 'inserted' });
      await settleManagedGitEffects(engine);
      if (durable) {
        expect(git(root, 'status', '--porcelain')).toBe('');
      }
      const notePath = join(root, 'notes/legacy-w.md');
      // Add an uncommitted YAML comment so mirrorPage marks the withdrawal mirror unverified.
      const before = readFileSync(notePath, 'utf8');
      writeFileSync(notePath, before.replace('title: Legacy W\n', 'title: Legacy W\n# uncommitted-legacy-comment\n'));

      const [fact] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE source_id='default' AND fact='Legacy withdrawal claim stays removable' AND expired_at IS NULL ORDER BY id LIMIT 1");
      expect(fact).toBeDefined();
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const reqId = randomUUID();
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `INSERT INTO persistence_requests(id,request_id,operation,source_id,source_incarnation,slug,worktree_id,state,principal_kind,principal_id,digest,intent,authority,intent_bytes,terminal_reservation)
           SELECT $1::uuid,$1::uuid,'forget',s.id,s.incarnation,'notes/legacy-w',$2::uuid,'committed','local_cli','test','legacy-w-digest','{}'::jsonb,'{"remote":false}'::jsonb,2,0
           FROM sources s WHERE s.id='default'`,
          [reqId, binding.worktree_id],
        );
        await withCoordinatedWrite(tx, ['default'], async () => {
          await recordFactWithdrawal(tx, Number(fact!.id), 'default', false, { requestId: reqId });
        }, { requestId: reqId, principal: { kind: 'local_cli', id: 'test' } });
        // Rewrite both withdrawal effects to pre-v155 legacy { source_scan: true } shape.
        await tx.executeRaw(`UPDATE persistence_effects SET data='{"source_scan":true}'::jsonb WHERE request_id=$1::uuid AND kind IN ('withdrawal-mirror','git')`, [reqId]);
      });

      await settleManagedGitEffects(engine);
      const effects = await engine.executeRaw<{ kind: string; state: string; error_code: string | null; data: any }>(
        `SELECT kind, state, error_code, data FROM persistence_effects WHERE request_id=$1::uuid AND kind IN ('withdrawal-mirror','git') ORDER BY kind`,
        [reqId],
      );
      expect(effects.map(e => ({ kind: e.kind, state: e.state, error_code: e.error_code }))).toEqual([
        { kind: 'git', state: 'committed', error_code: null },
        { kind: 'withdrawal-mirror', state: 'committed', error_code: null },
      ]);
      const gitData = typeof effects[0]!.data === 'string' ? JSON.parse(effects[0]!.data) : effects[0]!.data;
      expect(gitData.version).toBe(4);
      expect(gitData.unverified_slugs).toContain('notes/legacy-w');

      const afterDisk = readFileSync(notePath, 'utf8');
      expect(afterDisk).toContain('# uncommitted-legacy-comment\n');
      expect(afterDisk).toContain('~~Legacy withdrawal claim stays removable~~');
      if (durable) {
        expect(git(root, 'status', '--porcelain')).toBe('');
        const headText = git(root, 'show', 'HEAD:notes/legacy-w.md');
        expect(headText).toContain('~~Legacy withdrawal claim stays removable~~');
        expect(headText).toContain('# uncommitted-legacy-comment\n');
        resetLedgerCacheForTests();
        const isCommit = (r: LedgerRecord): r is Extract<LedgerRecord, { e: 'commit' }> => r.e === 'commit';
        const headSha = git(root, 'rev-parse', 'HEAD').trim();
        const entry = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === headSha);
        expect(entry).toBeDefined();
        expect(entry?.verified).toBeUndefined();
      }
    }, {
      ...brainOpts(),
      setup: ({ root }) => {
        mkdirSync(join(root, 'notes'), { recursive: true });
        writeFileSync(join(root, 'notes/legacy-w.md'), '---\ntype: note\ntitle: Legacy W\nzip: 02134\n---\n\n# Legacy W\n\nBody.\n');
        if (durable) {
          durableGitRepo(root, ['notes/legacy-w.md']);
        } else {
          git(root, 'init', '-b', 'main');
          git(root, 'config', 'user.email', 'test@example.com');
          git(root, 'config', 'user.name', 'Test');
          git(root, 'add', 'notes/legacy-w.md');
          git(root, 'commit', '-m', 'seed');
        }
      },
    });
    await runScenario(true);
    await runScenario(false);
  }, 180_000);

  test('expired dead-worker Git claim does not deadlock unverified withdrawal mirror while live Git claim still refuses', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    expect(await call(ctx, 'remember', { entity: 'notes/stale-claim', fact: 'Claim deadlock test fact', provenance: 'test', visibility: 'world' })).toMatchObject({ state: 'committed', status: 'inserted' });
    await settleManagedGitEffects(engine);

    const notePath = join(root, 'notes/stale-claim.md');
    const beforeWithComment = readFileSync(notePath, 'utf8').replace('title: Stale Claim\n', 'title: Stale Claim\n# uncommitted-stale-claim-comment\n');
    writeFileSync(notePath, beforeWithComment);

    // Fence out the background resident consumer while purge_fact admits so we can inject the sibling Git claim deterministically.
    const binding = (await getWorktreeBinding(engine, 'default'))!;
    const [wt] = await engine.executeRaw<{ owner_host_id: string }>('SELECT owner_host_id::text AS owner_host_id FROM persistence_worktrees WHERE id=$1::uuid', [binding.worktree_id]);
    await engine.executeRaw(
      `INSERT INTO persistence_consumers(host_id,pid,nonce,kind,mode,host_json_path,persistence_home,version,segment_reader,capabilities)
       VALUES($1::uuid,444444,'hold-until-claim','serve','full','/tmp/host.json','/tmp/p','0.60.880.0',true,ARRAY['head_pin_1']::text[])`,
      [wt!.owner_host_id],
    );

    const [fact] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE source_id='default' AND fact='Claim deadlock test fact' AND expired_at IS NULL ORDER BY id LIMIT 1");
    expect(fact).toBeDefined();
    const dry = await call(ctx, 'purge_fact', { id: Number(fact!.id), dry_run: true }) as { confirm_token: string; expected_revision: string };
    const purgeReqId = randomUUID();
    expect(await call(ctx, 'purge_fact', { id: Number(fact!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: purgeReqId })).toMatchObject({ state: 'committed' });
    const [purgeRow] = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id=$1', [purgeReqId]);
    expect(purgeRow).toBeDefined();

    // Stop the resident consumer so only our explicit runPersistenceEffects calls drive these effects (no concurrent lock or commit race).
    await disposePersistenceConsumer(engine);
    await engine.executeRaw(
      `DELETE FROM persistence_consumers WHERE host_id=$1::uuid AND nonce='hold-until-claim'`,
      [wt!.owner_host_id],
    );

    // Part 1: LIVE sibling Git claim must still refuse with writer_not_quiesced and leave disk untouched.
    const liveToken = randomUUID();
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      const [mRow] = await tx.executeRaw<{ state: string }>(
        `UPDATE persistence_effects SET error_code=NULL, outcome=NULL, next_attempt_at=now() - interval '1 second'
         WHERE request_id=$1::uuid AND kind='withdrawal-mirror' RETURNING state`,
        [purgeRow!.id],
      );
      expect(mRow?.state).toBe('queued');
      await tx.executeRaw(
        `UPDATE persistence_effects SET state='running', execution_token=$2::uuid, claim_owner='{"host_id":"other-live-worker"}'::jsonb, claim_expires_at=now() + interval '10 minutes'
         WHERE request_id=$1::uuid AND kind='git'`,
        [purgeRow!.id, liveToken],
      );
    });
    await runPersistenceEffects(engine, ctx.config, { hostId: localHostId(), limit: 20 });
    const [liveMirror] = await engine.executeRaw<{ state: string; error_code: string | null }>(
      `SELECT state, error_code FROM persistence_effects WHERE request_id=$1::uuid AND kind='withdrawal-mirror'`,
      [purgeRow!.id],
    );
    expect(liveMirror).toEqual({ state: 'queued', error_code: 'writer_not_quiesced' });
    expect(readFileSync(notePath, 'utf8')).toBe(beforeWithComment);

    // Part 2: EXPIRED dead-worker Git claim must be atomically cleared, upgraded to version 4, and both effects commit cleanly.
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw(
        `UPDATE persistence_effects SET claim_expires_at=now() - interval '10 minutes'
         WHERE request_id=$1::uuid AND kind='git'`,
        [purgeRow!.id],
      );
      await tx.executeRaw(
        `UPDATE persistence_effects SET next_attempt_at=now() - interval '1 second' WHERE request_id=$1::uuid AND kind='withdrawal-mirror'`,
        [purgeRow!.id],
      );
    });
    await settleManagedGitEffects(engine);
    const settled = await engine.executeRaw<{ kind: string; state: string; error_code: string | null; data: any }>(
      `SELECT kind, state, error_code, data FROM persistence_effects
       WHERE request_id=$1::uuid AND kind IN ('withdrawal-mirror','git') ORDER BY kind`,
      [purgeRow!.id],
    );
    expect(settled.map(e => ({ kind: e.kind, state: e.state, error_code: e.error_code }))).toEqual([
      { kind: 'git', state: 'committed', error_code: null },
      { kind: 'withdrawal-mirror', state: 'committed', error_code: null },
    ]);
    const gitData = typeof settled[0]!.data === 'string' ? JSON.parse(settled[0]!.data) : settled[0]!.data;
    expect(gitData.version).toBe(4);
    expect(gitData.unverified_slugs).toContain('notes/stale-claim');
    expect(readFileSync(notePath, 'utf8')).not.toContain('Claim deadlock test fact');
    expect(readFileSync(notePath, 'utf8')).toContain('# uncommitted-stale-claim-comment\n');
    expect(git(root, 'status', '--porcelain')).toBe('');
    resetLedgerCacheForTests();
    const isCommit = (r: LedgerRecord): r is Extract<LedgerRecord, { e: 'commit' }> => r.e === 'commit';
    const headSha = git(root, 'rev-parse', 'HEAD').trim();
    const entry = readLedger(join(root, '.git')).find((r): r is Extract<LedgerRecord, { e: 'commit' }> => isCommit(r) && r.sha === headSha);
    expect(entry).toBeDefined();
    expect(entry?.verified).toBeUndefined();
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/stale-claim.md'), '---\ntype: note\ntitle: Stale Claim\nzip: 02134\n---\n\n# Stale Claim\n\nBody.\n');
      durableGitRepo(root, ['notes/stale-claim.md']);
    },
  }), 180_000);

  test('coordinated append_page preserves leading newline+BOM and newline+NBSP frontmatter prefixes cleanly', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    for (const [slug, prefix, marker] of [
      ['notes/lead-bom', '\n\uFEFF', '# keep lead bom comment'],
      ['notes/lead-nbsp', '\n\u00a0\n', '# keep lead nbsp comment'],
    ] as const) {
      expect(await call(ctx, 'append_page', { slug, text: 'Appended line.' })).toMatchObject({ receipt: { state: 'committed' } });
      await settleManagedGitEffects(engine);
      const disk = readFileSync(join(root, slug + '.md'), 'utf8');
      expect(disk.startsWith(prefix + '---\n' + marker + '\n')).toBe(true);
      expect(disk).toContain('zip: 02134\n');
      expect(disk).toContain('Appended line.');
      expect(git(root, 'status', '--porcelain')).toBe('');
    }
    const syncLead = await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    expect(['up_to_date', 'synced']).toContain(syncLead.status);
    expect(syncLead.added).toBe(0);
    expect(syncLead.modified).toBe(0);
    expect(syncLead.failedFiles ?? 0).toBe(0);
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/lead-bom.md'), '\n\uFEFF---\n# keep lead bom comment\ntype: note\ntitle: Lead BOM\nzip: 02134\n---\n\nInitial.\n');
      writeFileSync(join(root, 'notes/lead-nbsp.md'), '\n\u00a0\n---\n# keep lead nbsp comment\ntype: note\ntitle: Lead NBSP\nzip: 02134\n---\n\nInitial.\n');
      durableGitRepo(root, ['notes/lead-bom.md', 'notes/lead-nbsp.md']);
    },
  }), 180_000);

  test('segmented >1 MiB writes on title-less comment-only page with whitespace H1 or immediate empty embedded fence preserve exact title and comment', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const wsPath = join(root, 'notes/seg-ws-h1.md');
    const wsBefore = await engine.getPage('notes/seg-ws-h1', { sourceId: 'default' });
    expect(wsBefore?.title).toBe('Original');
    expect(wsBefore?.body_storage).toBe('segmented');
    const filler = 'Segmented line with enough payload to exceed one megabyte cleanly.\n'.repeat(17_500);
    const wsSnap = await engine.readPageSnapshot('notes/seg-ws-h1', { sourceId: 'default' });
    expect(await call(ctx, 'put_page', {
      slug: 'notes/seg-ws-h1',
      expected_revision: wsSnap!.revision,
      content: '---\ntype: note\ntitle: Original\n---\n\n#  \n# Original\n\n' + filler,
    })).toMatchObject({ state: 'committed' });
    await settleManagedGitEffects(engine);
    const wsDisk = readFileSync(wsPath, 'utf8');
    expect(wsDisk).toContain('# keep seg ws comment\n');
    expect(wsDisk).toContain('title: Original\n');
    expect(parseMarkdown(wsDisk, 'notes/seg-ws-h1').title).toBe('Original');

    const embPath = join(root, 'notes/seg-emb-empty.md');
    expect(await call(ctx, 'append_page', { slug: 'notes/seg-emb-empty', text: '---' })).toMatchObject({ receipt: { state: 'committed' } });
    await settleManagedGitEffects(engine);
    const embDisk = readFileSync(embPath, 'utf8');
    expect(embDisk).toContain('# keep seg emb comment\n');
    expect(embDisk).toContain('title: Seg Emb Empty\n');
    expect(parseMarkdown(embDisk, 'notes/seg-emb-empty').title).toBe('Seg Emb Empty');
    expect(git(root, 'status', '--porcelain')).toBe('');
    const syncSeg = await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
    expect(['up_to_date', 'synced']).toContain(syncSeg.status);
    expect(syncSeg.added).toBe(0);
    expect(syncSeg.modified).toBe(0);
    expect(syncSeg.failedFiles ?? 0).toBe(0);
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      const filler = 'Segmented line with enough payload to exceed one megabyte cleanly.\n'.repeat(17_500);
      writeFileSync(join(root, 'notes/seg-ws-h1.md'), '---\n# keep seg ws comment\n---\n\n# Original\n\n' + filler);
      writeFileSync(join(root, 'notes/seg-emb-empty.md'), '---\n# keep seg emb comment\n---\n\n---\n---\ntitle: Unrelated\n' + filler);
      durableGitRepo(root, ['notes/seg-ws-h1.md', 'notes/seg-emb-empty.md']);
    },
  }), 180_000);

  test('classic unmanaged retention purge scrubs derived facts on disk even when target page B uses ---json frontmatter with DB-only content_flag (inline and segmented)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-13043-purge-json-'));
    const env = backend === 'postgres' ? (await pgTemplate!.clone()) : { engine: classicPglite!, close: async () => {} };
    const engine = env.engine;
    const mkRow = (rowNum: number, claim: string, context: string): ParsedFact => ({
      rowNum,
      kind: 'fact',
      claim,
      active: true,
      validFrom: '2026-12-22',
      validUntil: undefined,
      notability: 'high',
      visibility: 'world',
      context,
      source: 'mcp:put_page',
      confidence: 0.95,
    });
    const derivedClaim = 'Purge target derived claim from source A 7741';
    const directClaim = 'Direct retained claim on page B 8852';
    try {
      _resetWriteThroughCacheForTest();
      await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [tmp]);
      mkdirSync(join(tmp, 'companies'), { recursive: true });

      const sourceA = 'meetings/q4-json-inline';
      const targetInline = 'companies/acme-json-inline';
      const fenceInline = renderFactsTable([mkRow(1, derivedClaim, sourceA), mkRow(2, directClaim, 'owner note')]);
      const inlineDiskBefore = '---json\n{"owner":"alice","title":"Acme JSON Inline","type":"company"}\n---\n\n# Acme JSON Inline\n\nOverview.\n\n## Facts\n\n' + fenceInline + '\n';
      const inlineFile = join(tmp, targetInline + '.md');
      writeFileSync(inlineFile, inlineDiskBefore, 'utf8');
      await engine.putPage(sourceA, { type: 'meeting', title: 'Q4 JSON Inline', compiled_truth: '# Q4 JSON Inline\n\nSource.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
      await importFromContent(engine, targetInline, inlineDiskBefore, { noEmbed: true, sourceId: 'default', sourcePath: targetInline + '.md' });
      await engine.executeRaw(
        "UPDATE pages SET frontmatter = frontmatter || '{\"content_flag\":\"suspect\"}'::jsonb WHERE source_id = 'default' AND slug = $1",
        [targetInline],
      );
      await runExtractFacts(engine, { sourceId: 'default', slugs: [targetInline], deferEmbedding: true });
      const [srcARow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = $1", [sourceA]);
      const [fInline] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE source_id = 'default' AND fact = $1", [derivedClaim]);
      await recordDerivationInputs(engine, { table: 'facts', id: Number(fInline!.id), sourceId: 'default' }, [{ table: 'pages', id: Number(srcARow!.id) }]);

      const targetSegSafety = 'companies/acme-json-seg-safety';
      const targetSegUnspliceable = 'companies/acme-json-seg-fallback';
      const segPadding = 'Segmented derived target filler line to exceed one megabyte.\n'.repeat(18_500);
      const segClaim1 = 'Purge target segmented safety derived claim 7742';
      const segClaim2 = 'Purge target segmented fallback derived claim 7743';
      const segSafetyFile = join(tmp, targetSegSafety + '.md');
      const segFallbackFile = join(tmp, targetSegUnspliceable + '.md');
      const segSafetyDisk = '---json\n{"owner":"alice","title":"Acme JSON Seg Safety","type":"company"}\n---\n\n# Acme JSON Seg Safety\n\n' + segPadding + '\n## Facts\n\n' + renderFactsTable([mkRow(1, segClaim1, sourceA), mkRow(2, directClaim, 'owner note')]) + '\n';
      const segFallbackDisk = '---json\n{"owner":"alice","title":"Acme JSON Seg Fallback","type":"company"}\n---\n\n# Acme JSON Seg Fallback\n\n' + segPadding + '\n## Facts\n\n' + renderFactsTable([mkRow(1, segClaim2, sourceA), mkRow(2, directClaim, 'owner note')]) + '\n';
      writeFileSync(segSafetyFile, segSafetyDisk, 'utf8');
      writeFileSync(segFallbackFile, segFallbackDisk, 'utf8');
      await importFromContent(engine, targetSegSafety, segSafetyDisk, { noEmbed: true, sourceId: 'default', sourcePath: targetSegSafety + '.md' });
      await importFromContent(engine, targetSegUnspliceable, segFallbackDisk, { noEmbed: true, sourceId: 'default', sourcePath: targetSegUnspliceable + '.md' });
      expect((await engine.getPage(targetSegSafety, { sourceId: 'default' }))?.body_storage).toBe('segmented');
      expect((await engine.getPage(targetSegUnspliceable, { sourceId: 'default' }))?.body_storage).toBe('segmented');
      await engine.executeRaw(
        "UPDATE pages SET frontmatter = frontmatter || '{\"content_flag\":\"suspect\"}'::jsonb WHERE source_id = 'default' AND slug = $1",
        [targetSegSafety],
      );
      await engine.executeRaw(
        "UPDATE pages SET frontmatter = frontmatter || '{\"content_flag\":\"suspect\",\"db_only_extra\":\"force-unspliceable\"}'::jsonb WHERE source_id = 'default' AND slug = $1",
        [targetSegUnspliceable],
      );
      await runExtractFacts(engine, { sourceId: 'default', slugs: [targetSegSafety, targetSegUnspliceable], deferEmbedding: true });
      const [fSeg1] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE source_id = 'default' AND fact = $1", [segClaim1]);
      const [fSeg2] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE source_id = 'default' AND fact = $1", [segClaim2]);
      await recordDerivationInputs(engine, { table: 'facts', id: Number(fSeg1!.id), sourceId: 'default' }, [{ table: 'pages', id: Number(srcARow!.id) }]);
      await recordDerivationInputs(engine, { table: 'facts', id: Number(fSeg2!.id), sourceId: 'default' }, [{ table: 'pages', id: Number(srcARow!.id) }]);

      await engine.softDeletePage(sourceA, { sourceId: 'default' });
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.slugs).toContain(sourceA);

      const inlineAfter = readFileSync(inlineFile, 'utf8');
      expect(inlineAfter).not.toContain(derivedClaim);
      expect(inlineAfter).toContain(directClaim);
      expect(inlineAfter.startsWith('---json\n{"owner":"alice","title":"Acme JSON Inline","type":"company"}\n---\n')).toBe(true);

      const segSafetyAfter = readFileSync(segSafetyFile, 'utf8');
      expect(segSafetyAfter).not.toContain(segClaim1);
      expect(segSafetyAfter).toContain(directClaim);
      expect(segSafetyAfter.startsWith('---json\n{"owner":"alice","title":"Acme JSON Seg Safety","type":"company"}\n---\n')).toBe(true);

      // Direct writePageThrough on unspliceable segmented ---json + non-safety DB key:
      // ordinary write-through still fails closed (frontmatter_unspliceable), while erasure-mirror fallback writes cleanly.
      const ordinaryRes = await writePageThrough(engine, targetSegUnspliceable, { sourceId: 'default' });
      expect(ordinaryRes).toMatchObject({ written: false, skipped: 'frontmatter_unspliceable' });
      const fallbackRes = await writePageThrough(engine, targetSegUnspliceable, { sourceId: 'default', allowCanonicalFallbackForErasure: true });
      expect(fallbackRes.written).toBe(true);
      const segFallbackAfter = readFileSync(segFallbackFile, 'utf8');
      expect(segFallbackAfter).not.toContain(segClaim2);
      expect(segFallbackAfter).toContain(directClaim);
    } finally {
      await engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'default'").catch(() => undefined);
      await env.close();
      _resetWriteThroughCacheForTest();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  test('unmanaged inline retention purge catches up stale disk file matching older page_versions row without overwriting newer DB text', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-13043-purge-stale-'));
    const env = backend === 'postgres' ? (await pgTemplate!.clone()) : { engine: classicPglite!, close: async () => {} };
    const engine = env.engine;
    const mkRow = (rowNum: number, claim: string, context: string): ParsedFact => ({
      rowNum,
      kind: 'fact',
      claim,
      active: true,
      validFrom: '2026-12-22',
      validUntil: undefined,
      notability: 'high',
      visibility: 'world',
      context,
      source: 'mcp:put_page',
      confidence: 0.95,
    });
    const sourceA = 'meetings/q4-stale-src';
    const targetB = 'companies/acme-stale-target';
    const derivedClaim = 'Purge target derived claim stale test 9101';
    const directClaim = 'Direct retained claim stale test 9102';
    try {
      _resetWriteThroughCacheForTest();
      await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [tmp]);
      mkdirSync(join(tmp, 'companies'), { recursive: true });
      const fence = renderFactsTable([mkRow(1, derivedClaim, sourceA), mkRow(2, directClaim, 'owner note')]);
      const v1Disk = '---\n# keep stale test comment\ntype: company\ntitle: Acme Stale Target\nzip: 02134\n---\n\n# Acme Stale Target\n\nOld v1 disk body.\n\n## Facts\n\n' + fence + '\n';
      const v2Live = '---\ntype: company\ntitle: Acme Stale Target\nzip: 2134\n---\n\n# Acme Stale Target\n\nNewer v2 DB body written while disk stayed at v1.\n\n## Facts\n\n' + fence + '\n';
      const fileB = join(tmp, targetB + '.md');
      writeFileSync(fileB, v1Disk, 'utf8');
      await engine.putPage(sourceA, { type: 'meeting', title: 'Q4 Stale Src', compiled_truth: '# Q4 Stale Src\n\nSource.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
      await importFromContent(engine, targetB, v1Disk, { noEmbed: true, sourceId: 'default', sourcePath: targetB + '.md' });
      // Advance DB to v2 (creating a page_versions row for v1) WITHOUT rewriting fileB on disk.
      await importFromContent(engine, targetB, v2Live, { noEmbed: true, sourceId: 'default', sourcePath: targetB + '.md' });
      await runExtractFacts(engine, { sourceId: 'default', slugs: [targetB], deferEmbedding: true });
      const [srcARow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = $1", [sourceA]);
      const [fDerived] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE source_id = 'default' AND fact = $1", [derivedClaim]);
      await recordDerivationInputs(engine, { table: 'facts', id: Number(fDerived!.id), sourceId: 'default' }, [{ table: 'pages', id: Number(srcARow!.id) }]);

      await engine.softDeletePage(sourceA, { sourceId: 'default' });
      const purged = await purgeDeletedPagesCoordinated(engine, 0);
      expect(purged.slugs).toContain(sourceA);

      const diskAfter = readFileSync(fileB, 'utf8');
      expect(diskAfter).not.toContain(derivedClaim);
      expect(diskAfter).toContain(directClaim);
      // Must carry the newer v2 DB text, NOT regress disk to stale v1 text, while still preserving raw YAML comments & zip!
      expect(diskAfter).toContain('Newer v2 DB body written while disk stayed at v1.');
      expect(diskAfter).not.toContain('Old v1 disk body.');
      expect(diskAfter).toContain('# keep stale test comment\n');
      expect(diskAfter).toContain('zip: 02134\n');
    } finally {
      await engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'default'").catch(() => undefined);
      await env.close();
      _resetWriteThroughCacheForTest();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  test('managed segmented purge_fact on ---json page with DB-only subtype preserves ---json and never skips erasure as drift', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const slug = 'companies/seg-json-subtype';
    const filePath = join(root, slug + '.md');
    expect((await engine.getPage(slug, { sourceId: 'default' }))?.body_storage).toBe('segmented');
    // Simulate DB-only inferred schema-pack subtype absent from the ---json file.
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw(
        `UPDATE pages SET frontmatter = frontmatter || '{"subtype":"client"}'::jsonb WHERE source_id = 'default' AND slug = $1`,
        [slug],
      );
    }, { requestId: randomUUID(), principal: { kind: 'local_cli', id: 'test' } }));
    expect(await call(ctx, 'remember', { entity: slug, fact: 'Purge subtype secret fact 7788', provenance: 'test', visibility: 'world' })).toMatchObject({ state: 'committed', status: 'inserted' });
    await settleManagedGitEffects(engine);
    expect(readFileSync(filePath, 'utf8')).toContain('Purge subtype secret fact 7788');
    expect(readFileSync(filePath, 'utf8').startsWith('---json\n{"owner":"alice","title":"Seg Json Subtype","type":"company"}\n---\n')).toBe(true);

    const [factRow] = await engine.executeRaw<{ id: number }>(
      "SELECT id FROM facts WHERE source_id = 'default' AND fact = 'Purge subtype secret fact 7788' AND expired_at IS NULL ORDER BY id LIMIT 1",
    );
    const dry = await call(ctx, 'purge_fact', { id: Number(factRow!.id), dry_run: true }) as { confirm_token: string; expected_revision: string };
    expect(await call(ctx, 'purge_fact', { id: Number(factRow!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() })).toMatchObject({ state: 'committed' });
    await settleManagedGitEffects(engine);

    const diskAfter = readFileSync(filePath, 'utf8');
    expect(diskAfter).not.toContain('Purge subtype secret fact 7788');
    expect(diskAfter.startsWith('---json\n{"owner":"alice","title":"Seg Json Subtype","type":"company"}\n---\n')).toBe(true);
    expect(git(root, 'status', '--porcelain')).toBe('');
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'companies'), { recursive: true });
      const head = '---json\n{"owner":"alice","title":"Seg Json Subtype","type":"company"}\n---\n\n';
      const body = 'Segmented company profile body line to exceed one megabyte cleanly.\n'.repeat(17_000);
      writeFileSync(join(root, 'companies/seg-json-subtype.md'), head + body);
      durableGitRepo(root, ['companies/seg-json-subtype.md']);
    },
  }), 180_000);

  test('unmanaged writePageThrough erasure fallback writes fitting canonical stream when CRLF expansion crosses PUSH_SCAN_MAX_FILE_BYTES', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-13043-crlf-cap-'));
    const env = backend === 'postgres' ? (await pgTemplate!.clone()) : { engine: classicPglite!, close: async () => {} };
    const engine = env.engine;
    try {
      _resetWriteThroughCacheForTest();
      await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [tmp]);
      mkdirSync(join(tmp, 'notes'), { recursive: true });
      const slug = 'notes/crlf-cap-erasure';
      const filePath = join(tmp, slug + '.md');
      // CRLF header + LF body of 3,000,000 short lines (~24,000,100 bytes LF -> ~27,000,100 bytes if CRLF-expanded > 26,214,400).
      const head = '---\r\n# keep crlf cap comment\r\ntype: note\r\ntitle: CRLF Cap Erasure\r\n---\r\n\r\n';
      const lfBody = '1234567\n'.repeat(3_000_000);
      writeFileSync(filePath, head + lfBody, 'utf8');
      await importFromContent(engine, slug, '---\ntype: note\ntitle: CRLF Cap Erasure\n---\n\n' + lfBody.slice(0, lfBody.length - 8) + 'SCRUBED\n', {
        noEmbed: true,
        sourceId: 'default',
        sourcePath: slug + '.md',
      });
      // Ordinary write-through refuses CRLF cap expansion.
      const ordinary = await writePageThrough(engine, slug, { sourceId: 'default' });
      expect(ordinary).toMatchObject({ written: false, skipped: 'over_push_scan_cap' });
      // Erasure mirror falls back to fitting canonical scrubbed stream instead of skipping erasure.
      const erasure = await writePageThrough(engine, slug, { sourceId: 'default', allowCanonicalFallbackForErasure: true });
      expect(erasure.written).toBe(true);
      const afterBytes = readFileSync(filePath);
      expect(afterBytes.length).toBeLessThanOrEqual(PUSH_SCAN_MAX_FILE_BYTES);
      expect(afterBytes.subarray(afterBytes.length - 32).toString('utf8')).toContain('SCRUBED');
    } finally {
      await engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'default'").catch(() => undefined);
      await env.close();
      _resetWriteThroughCacheForTest();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 180_000);

  test('body-only writes after kept-import omitted tag preserve handwritten comments, anchors, and leading zeros without canonical fallback', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const slug = 'people/kept-anchor';
    const filePath = join(root, slug + '.md');
    const orig = readFileSync(filePath, 'utf8');
    // Simulate #13398 kept-import state: DB holds an extra tag 'db-only' that could not be added to 'tags: &t [team]' on disk.
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.addTag(slug, 'db-only', { sourceId: 'default' });
      await recordImportedFile(tx, 'default', snap.sourceIncarnation, snap.page.id, createHash('sha256').update(orig).digest('hex'));
    }, { requestId: randomUUID(), principal: { kind: 'local_cli', id: 'test' } }));

    // Body-only write #1 (add_timeline_entry) keeps omitted tag off disk and preserves comment, anchor, and 02134.
    await call(ctx, 'add_timeline_entry', { slug, date: '2026-06-01', summary: 'First check' });
    const after1 = readFileSync(filePath, 'utf8');
    expect(after1).toContain('# handwritten comment\n');
    expect(after1).toContain('zip: 02134\n');
    expect(after1).toContain('tags: &t [team]\n');
    expect(after1).toContain('First check');

    // A no-op put_page with extra blank lines must not overwrite recordImportedFile with a hash the disk file lacks.
    const snap1 = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    const noopRes = await call(ctx, 'put_page', {
      slug,
      content: serializePageToMarkdown(snap1.page, snap1.tags) + '\n\n',
      expected_revision: snap1.revision,
    });
    expect(noopRes).toMatchObject({ noop: true });
    expect(readFileSync(filePath, 'utf8')).toBe(after1);

    // Body-only write #2 immediately after also succeeds and keeps raw frontmatter intact.
    await call(ctx, 'add_timeline_entry', { slug, date: '2026-06-02', summary: 'Second check' });
    const after2 = readFileSync(filePath, 'utf8');
    expect(after2).toContain('# handwritten comment\n');
    expect(after2).toContain('zip: 02134\n');
    expect(after2).toContain('tags: &t [team]\n');
    expect(after2).toContain('Second check');

    // Explicit tag edit (add_tag) on anchor 'tags: &t [team]' still fails closed without wiping raw YAML.
    const err = await call(ctx, 'add_tag', { slug, tag: 'urgent' }).then(() => null, e => e as { code?: string; detail?: string });
    expect(err?.code).toBe('source_changed');
    expect(readFileSync(filePath, 'utf8')).toBe(after2);

    // An uncoordinated hand edit on disk still refuses source_changed.
    writeFileSync(filePath, after2.replace('Second check', 'Hand edited'));
    const driftErr = await call(ctx, 'add_timeline_entry', { slug, date: '2026-06-03', summary: 'Should refuse' }).then(() => null, e => e as { code?: string });
    expect(driftErr?.code).toBe('source_changed');
    expect(readFileSync(filePath, 'utf8')).toContain('Hand edited');
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(
        join(root, 'people/kept-anchor.md'),
        '---\n# handwritten comment\ntitle: Kept Anchor\ntype: person\nzip: 02134\ntags: &t [team]\n---\n\nWorks at acme-example.\n',
      );
      durableGitRepo(root, ['people/kept-anchor.md']);
    },
  }), 180_000);

  test('DB-only grandfather stamp validate: false allows remember and synchronous forget on matched ---json and merge-key pages while preserving raw frontmatter', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    for (const [slug, claim, mustKeep] of [
      ['notes/gf-json', 'Grandfather json fact 4411', '---json\n{"title":"GF Json","type":"note","zip":"02134"}\n---\n'],
      ['notes/gf-merge', 'Grandfather merge fact 4412', '# keep gf merge comment\n'],
    ] as const) {
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(
          `UPDATE pages SET frontmatter = frontmatter || '{"validate":false}'::jsonb WHERE source_id = 'default' AND slug = $1`,
          [slug],
        );
      }, { requestId: randomUUID(), principal: { kind: 'local_cli', id: 'test' } }));

      const rem = await call(ctx, 'remember', { entity: slug, fact: claim, provenance: 'test', visibility: 'world' });
      expect(rem).toMatchObject({ state: 'committed', status: 'inserted' });
      await settleManagedGitEffects(engine);
      const filePath = join(root, slug + '.md');
      const afterRemember = readFileSync(filePath, 'utf8');
      expect(afterRemember).toContain(claim);
      expect(afterRemember).toContain(mustKeep);
      if (slug === 'notes/gf-merge') {
        expect(afterRemember).toContain('<<: *d\n');
        expect(afterRemember).toContain('zip: 02134\n');
      }

      const [factRow] = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = 'default' AND fact = $1 AND expired_at IS NULL ORDER BY id LIMIT 1`,
        [claim],
      );
      const forgot = await call(ctx, 'forget', { id: Number(factRow!.id) });
      expect(forgot).toMatchObject({ state: 'committed' });
      await settleManagedGitEffects(engine);
      const afterForget = readFileSync(filePath, 'utf8');
      expect(afterForget).toContain(mustKeep);
      expect(afterForget).not.toMatch(new RegExp(`\\|\\s*${claim}\\s*\\|[^\\n]*\\|\\s*\\|\\s*chat`));
      if (slug === 'notes/gf-merge') {
        expect(afterForget).toContain('<<: *d\n');
        expect(afterForget).toContain('zip: 02134\n');
      }
    }
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'notes'), { recursive: true });
      writeFileSync(join(root, 'notes/gf-json.md'), '---json\n{"title":"GF Json","type":"note","zip":"02134"}\n---\n\nJSON body.\n');
      writeFileSync(join(root, 'notes/gf-merge.md'), '---\n# keep gf merge comment\ndefaults: &d\n  env: prod\n<<: *d\ntitle: GF Merge\ntype: note\nzip: 02134\n---\n\nMerge body.\n');
      durableGitRepo(root, ['notes/gf-json.md', 'notes/gf-merge.md']);
    },
  }), 180_000);

  test('strict canonical Git crash replay on kept-import omitted-tag page completes replay, accepts a second update, and still refuses hand edits', () => managedBrain(async ({ engine, ctx, root }) => {
    await strict(engine);
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const slug = 'people/kept-strict-replay';
    const filePath = join(root, slug + '.md');
    const orig = readFileSync(filePath, 'utf8');
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.addTag(slug, 'db-only', { sourceId: 'default' });
      await recordImportedFile(tx, 'default', snap.sourceIncarnation, snap.page.id, createHash('sha256').update(orig).digest('hex'));
    }, { requestId: randomUUID(), principal: { kind: 'local_cli', id: 'test' } }));

    // Crash after strict door commit, before DB transaction commit: replay must recognize its own omitted-tag commit and refresh recordImportedFile.
    const reqId = randomUUID();
    let crashHead = '';
    installFaultHook(async (point, detail) => {
      if (point === 'publication:before_commit' && detail.requestId === reqId && !crashHead) {
        crashHead = git(root, 'rev-parse', 'HEAD').trim();
        throw Object.assign(new Error('simulated crash after strict door commit'), { code: 'CONNECTION_CLOSED' });
      }
    });
    try {
      expect(await call(ctx, 'add_timeline_entry', { slug, date: '2026-06-10', summary: 'Strict replay check 1', request_id: reqId })).toMatchObject({ state: 'committed' });
    } finally { installFaultHook(undefined); }
    expect(crashHead).not.toBe('');
    expect(git(root, 'rev-parse', 'HEAD').trim()).toBe(crashHead);
    const after1 = readFileSync(filePath, 'utf8');
    expect(after1).toContain('# keep strict replay comment\n');
    expect(after1).toContain('zip: 02134\n');
    expect(after1).toContain('tags: &t [team]\n');
    expect(after1).toContain('Strict replay check 1');

    // Second body update must succeed because replay refreshed recordImportedFile.
    expect(await call(ctx, 'add_timeline_entry', { slug, date: '2026-06-11', summary: 'Strict replay check 2' })).toMatchObject({ state: 'committed' });
    const after2 = readFileSync(filePath, 'utf8');
    expect(after2).toContain('# keep strict replay comment\n');
    expect(after2).toContain('zip: 02134\n');
    expect(after2).toContain('tags: &t [team]\n');
    expect(after2).toContain('Strict replay check 2');

    // Unrelated hand edit committed to Git must still refuse as pending_import/source_changed.
    writeFileSync(filePath, after2.replace('# keep strict replay comment', '# hand edited comment'));
    commitAll(root, 'unrelated hand edit');
    const handErr = await call(ctx, 'add_timeline_entry', { slug, date: '2026-06-12', summary: 'Should refuse hand commit' }).then(() => null, e => e as { code?: string });
    expect(handErr?.code).toBe('source_changed');
    expect(readFileSync(filePath, 'utf8')).toContain('# hand edited comment');
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(
        join(root, 'people/kept-strict-replay.md'),
        '---\n# keep strict replay comment\ntitle: Kept Strict Replay\ntype: person\nzip: 02134\ntags: &t [team]\n---\n\nWorks at acme-example.\n',
      );
      durableGitRepo(root, ['people/kept-strict-replay.md']);
    },
  }), 180_000);

  test('synchronous forget commits cleanly after body-only writes on a kept-import omitted-tag page and preserves raw frontmatter', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const slug = 'people/kept-forget';
    const filePath = join(root, slug + '.md');
    const orig = readFileSync(filePath, 'utf8');
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.addTag(slug, 'db-only', { sourceId: 'default' });
      await recordImportedFile(tx, 'default', snap.sourceIncarnation, snap.page.id, createHash('sha256').update(orig).digest('hex'));
    }, { requestId: randomUUID(), principal: { kind: 'local_cli', id: 'test' } }));

    // Normal body-only write keeps omitted tag off disk and refreshes recordImportedFile.
    expect(await call(ctx, 'add_timeline_entry', { slug, date: '2026-06-15', summary: 'Pre-forget check' })).toMatchObject({ state: 'committed' });

    // Synchronous forget must pass source_incarnation, match kept-import checkpoint, strike the fact, and preserve raw frontmatter.
    const [factRow] = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM facts WHERE source_id = 'default' AND entity_slug = $1 AND expired_at IS NULL LIMIT 1`,
      [slug],
    );
    expect(await call(ctx, 'forget', { id: Number(factRow!.id) })).toMatchObject({ state: 'committed', expired: true });
    await settleManagedGitEffects(engine);
    const afterForget = readFileSync(filePath, 'utf8');
    expect(afterForget).toContain('# keep forget comment\n');
    expect(afterForget).toContain('zip: 02134\n');
    expect(afterForget).toContain('tags: &t [team]\n');
    expect(afterForget).not.toMatch(/Kept forget active claim[^\n]*\|\s*\|\s*test/);

    // Subsequent body-only write still commits cleanly.
    expect(await call(ctx, 'add_timeline_entry', { slug, date: '2026-06-16', summary: 'Post-forget check' })).toMatchObject({ state: 'committed' });
    const afterNext = readFileSync(filePath, 'utf8');
    expect(afterNext).toContain('# keep forget comment\n');
    expect(afterNext).toContain('tags: &t [team]\n');
    expect(afterNext).toContain('Post-forget check');
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(
        join(root, 'people/kept-forget.md'),
        '---\n# keep forget comment\ntitle: Kept Forget\ntype: person\nzip: 02134\ntags: &t [team]\n---\n\nWorks at acme-example.\n\n## Facts\n\n'
        + factsFenceBlock(['| 1 | Kept forget active claim | fact | 1.0 | world | medium | 2026-01-01 |  | test |  |'], '\n') + '\n',
      );
      durableGitRepo(root, ['people/kept-forget.md']);
    },
  }), 180_000);

  test('consecutive purge_fact mirrors on a kept-import omitted-tag page erase both facts on disk and in Git HEAD, settle all effects, and allow subsequent writes', () => managedBrain(async ({ engine, ctx, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const slug = 'people/kept-purge';
    const filePath = join(root, slug + '.md');
    const orig = readFileSync(filePath, 'utf8');
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.addTag(slug, 'db-only', { sourceId: 'default' });
      await recordImportedFile(tx, 'default', snap.sourceIncarnation, snap.page.id, createHash('sha256').update(orig).digest('hex'));
    }, { requestId: randomUUID(), principal: { kind: 'local_cli', id: 'test' } }));

    for (const claim of ['Kept purge secret alpha 9101', 'Kept purge secret beta 9102']) {
      const [factRow] = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = 'default' AND fact = $1 LIMIT 1`,
        [claim],
      );
      const dry = await call(ctx, 'purge_fact', { id: Number(factRow!.id), dry_run: true }) as { confirm_token: string; expected_revision: string };
      expect(await call(ctx, 'purge_fact', { id: Number(factRow!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() })).toMatchObject({ state: 'committed' });
      await settleManagedGitEffects(engine);
    }

    const onDisk = readFileSync(filePath, 'utf8');
    const inHead = git(root, 'show', `HEAD:${slug}.md`);
    for (const view of [onDisk, inHead]) {
      expect(view).not.toContain('Kept purge secret alpha 9101');
      expect(view).not.toContain('Kept purge secret beta 9102');
      expect(view).toContain('# keep purge comment\n');
      expect(view).toContain('zip: 02134\n');
      expect(view).toContain('tags: &t [team]\n');
    }
    const pendingEffects = await engine.executeRaw<{ count: string }>(
      `SELECT count(*)::text AS count FROM persistence_effects WHERE source_id = 'default' AND kind IN ('withdrawal-mirror', 'git') AND state NOT IN ('committed')`,
    );
    expect(Number(pendingEffects[0]!.count)).toBe(0);

    // Subsequent ordinary write commits cleanly too.
    expect(await call(ctx, 'add_timeline_entry', { slug, date: '2026-06-20', summary: 'Post-purge check' })).toMatchObject({ state: 'committed' });
    await settleManagedGitEffects(engine);
    expect(readFileSync(filePath, 'utf8')).toContain('Post-purge check');
    expect(git(root, 'show', `HEAD:${slug}.md`)).toContain('Post-purge check');
  }, {
    ...brainOpts(),
    setup: ({ root }) => {
      mkdirSync(join(root, 'people'), { recursive: true });
      writeFileSync(
        join(root, 'people/kept-purge.md'),
        '---\n# keep purge comment\ntitle: Kept Purge\ntype: person\nzip: 02134\ntags: &t [team]\n---\n\nWorks at acme-example.\n\n## Facts\n\n'
        + factsFenceBlock([
          '| 1 | Kept purge secret alpha 9101 | fact | 1.0 | world | medium | 2026-01-01 |  | test |  |',
          '| 2 | Kept purge secret beta 9102 | fact | 1.0 | world | medium | 2026-01-02 |  | test |  |',
        ], '\n') + '\n',
      );
      durableGitRepo(root, ['people/kept-purge.md']);
    },
  }), 180_000);
});
