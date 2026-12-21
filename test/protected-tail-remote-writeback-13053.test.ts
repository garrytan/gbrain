/**
 * #13053: remote write-back must preserve everything sanitizeRemoteBody hides
 * under combined PROTECTED_PAIRS (facts + takes), including quoted facts markers,
 * paired quoted facts examples, and cross-pair quoted facts + takes sequences,
 * while preserving target_fence_malformed for live malformed fences and allowing
 * valid edits above quoted markers as well as local writes.
 *
 * Runs on PGLite and, when DATABASE_URL is set, live PostgreSQL 16.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence } from '../src/core/facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END, parseTakesFence } from '../src/core/takes-fence.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PAGE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { prepareStreamedUpload } from '../src/core/persistence/upload-streamed.ts';
import { prepareManagedSyncMutation } from '../src/core/persistence/sync-prepare.ts';
import { prepareReconcileResult } from '../src/core/persistence/reconcile-prepare.ts';
import { reconcileCanonical } from '../src/core/persistence/reconcile-merge.ts';
import type { ReconcileState } from '../src/core/persistence/reconcile-state.ts';
import { preserveProtectedTakes } from '../src/core/persistence/protected-takes.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { durableGitRepo } from './helpers/git-publication.ts';

type McpOut = { content: Array<{ text: string }>; isError?: boolean };

const sha256Hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const FACTS_HEADER = [
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
].join('\n');

const factRow = (num: number, claim: string, visibility: 'world' | 'private' = 'world') =>
  `| ${num} | ${claim} | fact | 1.0 | ${visibility} | high | 2026-01-15 |  | note |  |`;

const factsFence = (rows: string[]) => `${FACTS_FENCE_BEGIN}\n${FACTS_HEADER}\n${rows.join('\n')}\n${FACTS_FENCE_END}`;

const TAKES_HEADER = [
  '| # | claim | kind | who | weight | since | source |',
  '|---|-------|------|-----|--------|-------|--------|',
].join('\n');

const takesFence = (claim: string) =>
  `${TAKES_FENCE_BEGIN}\n${TAKES_HEADER}\n| 1 | ${claim} | take | alice-example | 0.8 | 2026-01 | note |\n${TAKES_FENCE_END}`;

const remoteAuth = {
  token: 'tok-13053',
  clientId: 'agent-13053-example',
  principal: { kind: 'oauth_client' as const, id: 'agent-13053-example' },
  scopes: ['read', 'write'],
  sourceId: 'default',
  allowedSources: ['default'],
};

for (const backend of testBackends()) {
  describe(`#13053 remote protected-tail write-back (${backend})`, () => {
    let engine: BrainEngine;
    let closePostgres: (() => Promise<void>) | undefined;
    let rootDir: string;
    let homeDir: string;
    let localReg: LocalRegistration;
    let remoteReg: LocalRegistration;

    const call = async (op: string, params: Record<string, unknown>, remote = true) => {
      const reg = remote ? remoteReg : localReg;
      const out = await withEnv({ GBRAIN_HOME: homeDir }, () =>
        withVerifiedLocalRegistration(engine, reg, () =>
          dispatchToolCall(engine, op, (['upload_page_part', 'commit_page_upload', 'get_page'].includes(op) ? params : { request_id: randomUUID(), ...params }), {
            remote,
            transport: remote ? 'stdio' : undefined,
            config: { engine: backend },
            sourceId: 'default',
            ...(remote ? { auth: remoteAuth } : {}),
            logger: { info() {}, warn() {}, error() {} },
          } as never),
        ),
      ) as McpOut;
      const text = out.content[0]?.text ?? '{}';
      return { isError: out.isError === true, json: JSON.parse(text) as Record<string, unknown>, text };
    };

    const seedLocal = async (slug: string, body: string, type = 'note', title = 'Example Page') => {
      const res = await call('put_page', {
        slug,
        content: `---\ntitle: ${title}\ntype: ${type}\n---\n\n${body}`,
        wait_ms: 25_000,
      }, false);
      expect({ slug, isError: res.isError, text: res.text.slice(0, 300) }).toMatchObject({ slug, isError: false });
    };

    const readBody = async (slug: string) => {
      const rows = await engine.executeRaw<{ compiled_truth: string; timeline: string | null }>(
        'SELECT compiled_truth, timeline FROM pages WHERE source_id = $1 AND slug = $2',
        ['default', slug],
      );
      return { truth: rows[0]?.compiled_truth ?? '', timeline: rows[0]?.timeline ?? '' };
    };

    const activeFacts = async (slug: string) => {
      const rows = await engine.executeRaw<{ fact: string }>(
        'SELECT fact FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL ORDER BY row_num, id',
        ['default', slug],
      );
      return rows.map(r => r.fact);
    };

    const activeTakes = async (slug: string) => {
      const rows = await engine.executeRaw<{ claim: string }>(
        `SELECT t.claim FROM takes t JOIN pages p ON p.id = t.page_id
         WHERE p.source_id = $1 AND p.slug = $2 AND t.active = true ORDER BY t.row_num, t.id`,
        ['default', slug],
      );
      return rows.map(r => r.claim);
    };

    const remoteRoundTripPut = async (slug: string, transform: (content: string) => string = s => s) => {
      const read = await call('get_page', { slug, include_content: true }, true);
      expect(read.isError).toBe(false);
      const res = await call('put_page', {
        slug,
        content: transform(String(read.json.content)),
        expected_revision: read.json.revision,
        wait_ms: 25_000,
      }, true);
      return {
        isError: res.isError,
        code: (res.json.code ?? res.json.error) as string | undefined,
        reason: res.json.reason as string | undefined,
        message: String(res.json.message ?? res.text),
      };
    };

    beforeAll(async () => {
      rootDir = mkdtempSync(join(tmpdir(), `gb-13053-${backend}-`));
      homeDir = join(rootDir, 'home');
      mkdirSync(homeDir, { recursive: true });
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
      _resetWriteThroughCacheForTest();
      if (backend === 'pglite') {
        const pg = new PGLiteEngine();
        await pg.connect({ database_path: join(rootDir, 'pglite') });
        await pg.initSchema();
        engine = pg;
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePostgres = pg.close;
      }
      await engine.setConfig('sync.write_through', 'false');
      await engine.setConfig('write_gate.agent_mode', 'off');
      await engine.executeRaw(
        `INSERT INTO oauth_clients(client_id, client_name, scope, source_id)
         VALUES ($1, 'Synthetic Remote Agent', 'read write', 'default')
         ON CONFLICT (client_id) DO NOTHING`,
        [remoteAuth.clientId],
      );
      await withEnv({ GBRAIN_HOME: homeDir }, async () => {
        localReg = await registerLocalWriter(engine, 'cli');
        remoteReg = await registerLocalWriter(engine, 'stdio', { sourceIds: ['*'], operations: null, slugPrefixes: null, scopes: ['read', 'write'] });
      });
    }, 120_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
      await closePostgres?.();
      resetGateway();
      rmSync(rootDir, { recursive: true, force: true });
    });

    test('1. remote put_page refuses truncated read-back after inline-code quoted facts begin marker and keeps hidden prose', async () => {
      const slug = 'notes/quoted-facts-prose-example';
      await seedLocal(slug, [
        'Intro paragraph before marker.',
        `Facts use \`${FACTS_FENCE_BEGIN}\` to begin the table.`,
        'Critical renewal terms for Acme Example stay below the mention.',
      ].join('\n\n'));
      const beforeRev = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;

      const out = await remoteRoundTripPut(slug);
      expect(out.isError).toBe(true);
      expect(out.code).toBe('invalid_params');
      expect((await readBody(slug)).truth).toContain('Critical renewal terms for Acme Example');
      expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision).toBe(beforeRev);
    }, 60_000);

    test('2. remote put_page refuses truncated read-back above a live Facts table and never retires world-visible facts', async () => {
      const slug = 'people/alice-example';
      await seedLocal(slug, [
        'Alice Example leads product strategy.',
        `Notes document \`${FACTS_FENCE_BEGIN}\` in inline code.`,
        'Follow-up summary for Widget Co partnership.',
      ].join('\n\n'), 'person', 'Alice Example');

      for (const [fact, visibility] of [
        ['Alice Example speaks Japanese', 'world'],
        ['Alice Example advises Acme Example', 'world'],
        ['Alice Example private compensation note', 'private'],
      ] as const) {
        const rem = await call('remember', { fact, entity: slug, provenance: 'unit-test', visibility }, false);
        expect(rem.isError).toBe(false);
      }

      const out = await remoteRoundTripPut(slug);
      expect(out.isError).toBe(true);
      expect(out.code).toBe('invalid_params');
      expect((await readBody(slug)).truth).toContain('Follow-up summary for Widget Co partnership.');
      expect(await activeFacts(slug)).toEqual([
        'Alice Example speaks Japanese',
        'Alice Example advises Acme Example',
        'Alice Example private compensation note',
      ]);
    }, 60_000);

    test('3. remote put_page refuses paired quoted facts examples in fenced code blocks (private row and unparseable syntax)', async () => {
      const slugPrivate = 'notes/quoted-facts-private-block-example';
      await seedLocal(slugPrivate, [
        'Format reference:',
        '```markdown',
        factsFence([factRow(1, 'Example private claim inside docs', 'private')]),
        '```',
        'Closing paragraph after code block.',
      ].join('\n'));

      const resPrivate = await remoteRoundTripPut(slugPrivate);
      expect(resPrivate.isError).toBe(true);
      expect(resPrivate.code).toBe('invalid_params');
      expect((await readBody(slugPrivate)).truth).toContain('Example private claim inside docs');

      const slugUnparseable = 'notes/quoted-facts-unparseable-block-example';
      await seedLocal(slugUnparseable, [
        'Minimal sketch:',
        '```markdown',
        FACTS_FENCE_BEGIN,
        '| 1 | EXAMPLE-SKETCH-ROW |',
        FACTS_FENCE_END,
        '```',
        'After sketch.',
      ].join('\n'));

      const resUnparseable = await remoteRoundTripPut(slugUnparseable);
      expect(resUnparseable.isError).toBe(true);
      expect(resUnparseable.code).toBe('invalid_params');
      expect((await readBody(slugUnparseable)).truth).toContain('EXAMPLE-SKETCH-ROW');
    }, 60_000);

    test('4. cross-pair: quoted facts marker followed by live takes fence (and closing quoted facts end + trailing prose) refuses without dropping prose or takes', async () => {
      const slugOpen = 'notes/cross-pair-quoted-facts-takes-example';
      await seedLocal(slugOpen, [
        'Lead paragraph above quoted marker.',
        `Marker mention: \`${FACTS_FENCE_BEGIN}\`.`,
        'Middle prose between quoted facts and takes.',
        takesFence('Fund A closes in Q4'),
        'Trailing prose after takes fence.',
      ].join('\n\n'));

      const resOpen = await remoteRoundTripPut(slugOpen);
      expect(resOpen.isError).toBe(true);
      expect(resOpen.code).toBe('invalid_params');
      const openBody = (await readBody(slugOpen)).truth;
      expect(openBody).toContain('Middle prose between quoted facts and takes.');
      expect(openBody).toContain('Trailing prose after takes fence.');
      expect(await activeTakes(slugOpen)).toEqual(['Fund A closes in Q4']);

      const slugBracketed = 'notes/cross-pair-bracketed-facts-takes-example';
      await seedLocal(slugBracketed, [
        'Top section.',
        `Open token \`${FACTS_FENCE_BEGIN}\`.`,
        'Interior note.',
        takesFence('Widget Co doubles retention'),
        `Close token \`${FACTS_FENCE_END}\`.`,
        'Final trailing paragraph hidden by combined PROTECTED_PAIRS.',
      ].join('\n\n'));

      const resBracketed = await remoteRoundTripPut(slugBracketed);
      expect(resBracketed.isError).toBe(true);
      expect(resBracketed.code).toBe('invalid_params');
      const bracketedBody = (await readBody(slugBracketed)).truth;
      expect(bracketedBody).toContain('Final trailing paragraph hidden by combined PROTECTED_PAIRS.');
      expect(await activeTakes(slugBracketed)).toEqual(['Widget Co doubles retention']);
    }, 60_000);

    test('5. quoted facts marker in the timeline section is protected identically to compiled_truth', async () => {
      const slug = 'notes/quoted-facts-timeline-example';
      await seedLocal(slug, [
        'Main body prose.',
        '<!-- timeline -->',
        '- **2026-01-10** | note — First timeline item.',
        `- **2026-01-11** | note — Discussed \`${FACTS_FENCE_BEGIN}\` syntax.`,
        '- **2026-01-12** | note — Hidden timeline entry after quoted marker.',
      ].join('\n\n'));

      const out = await remoteRoundTripPut(slug);
      expect(out.isError).toBe(true);
      expect(out.code).toBe('invalid_params');
      expect((await readBody(slug)).timeline).toContain('Hidden timeline entry after quoted marker.');
    }, 60_000);

    test('6. sibling write paths: put_pages, capture, commit_page_upload (inline + streamed over PAGE_MAX_BYTES) all protect quoted facts', async () => {
      const slug = 'notes/siblings-quoted-facts-example';
      await seedLocal(slug, [
        'Header line.',
        `Reference \`${FACTS_FENCE_BEGIN}\` in code.`,
        'Preserved sibling tail for Acme Example.',
      ].join('\n\n'));
      const read = await call('get_page', { slug, include_content: true }, true);
      expect(read.isError).toBe(false);
      const truncated = String(read.json.content);
      const rev = String(read.json.revision);

      // 6a. put_pages
      const batch = await call('put_pages', {
        pages: [{ slug, content: truncated, expected_revision: rev }],
        wait_ms: 25_000,
      }, true);
      expect((await readBody(slug)).truth).toContain('Preserved sibling tail for Acme Example.');
      const pagesOut = (batch.json.pages ?? []) as Array<Record<string, unknown>>;
      expect(batch.isError || pagesOut.some(p => p.state === 'failed' || p.error)).toBe(true);

      // 6b. capture targeting the existing slug
      const cap = await call('capture', { slug, content: truncated, expected_revision: rev }, true);
      expect(cap.isError).toBe(true);
      expect((cap.json.code ?? cap.json.error)).toBe('invalid_params');
      expect((await readBody(slug)).truth).toContain('Preserved sibling tail for Acme Example.');

      // 6c. commit_page_upload (inline <= PAGE_MAX_BYTES)
      const uploadBytes = Buffer.byteLength(truncated, 'utf8');
      const uploadSha = sha256Hex(truncated);
      const begun = await call('begin_page_upload', {
        slug,
        mode: 'replace',
        total_bytes: uploadBytes,
        sha256: uploadSha,
        expected_revision: rev,
        request_id: randomUUID(),
      }, true);
      expect({ isError: begun.isError, text: begun.text.slice(0, 300) }).toMatchObject({ isError: false });
      const uploadId = String(begun.json.upload_id);
      const part = await call('upload_page_part', {
        upload_id: uploadId,
        part: 0,
        text: truncated,
        part_sha256: uploadSha,
      }, true);
      expect({ isError: part.isError, text: part.text.slice(0, 300) }).toMatchObject({ isError: false });
      const committed = await call('commit_page_upload', { upload_id: uploadId, wait_ms: 25_000 }, true);
      expect(committed.isError).toBe(true);
      expect((committed.json.code ?? committed.json.error)).toBe('invalid_params');
      expect((await readBody(slug)).truth).toContain('Preserved sibling tail for Acme Example.');

      // 6d. prepareStreamedUpload (> PAGE_MAX_BYTES) on inline AND segmented stored pages
      const expectStreamedRefusal = async (targetSlug: string, expectedReason: 'facts' | 'takes') => {
        const snap = (await engine.readPageSnapshot(targetSlug, { sourceId: 'default' }))!;
        const fakeRow = {
          id: randomUUID(),
          request_id: randomUUID(),
          operation: 'put_page',
          source_id: 'default',
          slug: targetSlug,
          page_id: snap.page.id,
          principal_kind: 'oauth_client',
          principal_id: remoteAuth.clientId,
          authority: { remote: true, principal: remoteAuth.principal, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] },
          intent: { expected_revision: snap.revision },
        };
        const fakeRef = { kind: 'staging' as const, staging_id: randomUUID(), sha256: '0'.repeat(64), bytes: PAGE_MAX_BYTES + 1 };
        let caught: unknown;
        try { await prepareStreamedUpload(engine, fakeRow as never, fakeRef); } catch (err) { caught = err; }
        expect(caught).toBeInstanceOf(OperationError);
        expect((caught as OperationError).code).toBe('upload_protected_content');
        expect((caught as OperationError).reason).toBe(expectedReason);
      };

      await expectStreamedRefusal(slug, 'facts');

      const pairedSlug = 'notes/streamed-inline-paired-facts-example';
      await seedLocal(pairedSlug, `Intro.\n\n\`\`\`markdown\n${factsFence([factRow(1, 'Doc private', 'private')])}\n\`\`\`\n`);
      await expectStreamedRefusal(pairedSlug, 'facts');

      await engine.setConfig('pages.segmented_storage', 'on');
      try {
        const bigPad = 'Synthetic paragraph line for segmented storage testing.\n'.repeat(22_000);
        const segUnpairedSlug = 'notes/streamed-seg-unpaired-facts-example';
        await importFromContent(engine, segUnpairedSlug,
          `---\ntitle: Segmented Unpaired\ntype: note\n---\n\n${bigPad}\nSee \`${FACTS_FENCE_BEGIN}\`.\n\nHidden segmented tail.\n`,
          { sourceId: 'default', noEmbed: true });
        expect((await engine.readPageSnapshot(segUnpairedSlug, { sourceId: 'default' }))!.page.body_storage).toBe('segmented');
        await expectStreamedRefusal(segUnpairedSlug, 'facts');

        const segPairedSlug = 'notes/streamed-seg-paired-facts-example';
        await importFromContent(engine, segPairedSlug,
          `---\ntitle: Segmented Paired\ntype: note\n---\n\n${bigPad}\n\`\`\`markdown\n${factsFence([factRow(1, 'Segmented quoted example', 'world')])}\n\`\`\`\n`,
          { sourceId: 'default', noEmbed: true });
        expect((await engine.readPageSnapshot(segPairedSlug, { sourceId: 'default' }))!.page.body_storage).toBe('segmented');
        await expectStreamedRefusal(segPairedSlug, 'facts');

        const segTakesTailSlug = 'notes/streamed-seg-unpaired-takes-example';
        await importFromContent(engine, segTakesTailSlug,
          `---\ntitle: Segmented Takes Tail\ntype: note\n---\n\n${bigPad}\nSee \`${TAKES_FENCE_BEGIN}\`.\n\nHidden takes tail.\n`,
          { sourceId: 'default', noEmbed: true });
        expect((await engine.readPageSnapshot(segTakesTailSlug, { sourceId: 'default' }))!.page.body_storage).toBe('segmented');
        await expectStreamedRefusal(segTakesTailSlug, 'takes');

        const segWorldOnlySlug = 'notes/streamed-seg-world-only-control-example';
        await importFromContent(engine, segWorldOnlySlug,
          `---\ntitle: Segmented World Only\ntype: note\n---\n\n${bigPad}\n## Facts\n\n${factsFence([factRow(1, 'Public world fact', 'world')])}\n`,
          { sourceId: 'default', noEmbed: true });
        const ctrlSnap = (await engine.readPageSnapshot(segWorldOnlySlug, { sourceId: 'default' }))!;
        expect(ctrlSnap.page.body_storage).toBe('segmented');
        const ctrlRow = {
          id: randomUUID(),
          request_id: randomUUID(),
          operation: 'put_page',
          source_id: 'default',
          slug: segWorldOnlySlug,
          page_id: ctrlSnap.page.id,
          principal_kind: 'oauth_client',
          principal_id: remoteAuth.clientId,
          authority: { remote: true, principal: remoteAuth.principal, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] },
          intent: { expected_revision: ctrlSnap.revision },
        };
        let ctrlErr: unknown;
        try {
          await prepareStreamedUpload(engine, ctrlRow as never, { kind: 'staging', staging_id: randomUUID(), sha256: '0'.repeat(64), bytes: PAGE_MAX_BYTES + 1 });
        } catch (err) { ctrlErr = err; }
        expect(ctrlErr).toBeInstanceOf(OperationError);
        expect((ctrlErr as OperationError).code).not.toBe('upload_protected_content');
      } finally {
        await engine.setConfig('pages.segmented_storage', 'off');
      }
    }, 120_000);

    test('7. edit_page allows valid edits above quoted markers while preserving hidden tail/facts/takes, and blocks edits below; revert_version protects hidden tails remotely', async () => {
      const slug = 'notes/edit-and-revert-quoted-example';
      await seedLocal(slug, '## Overview\n\nInitial overview paragraph.\n');
      const v1Rev = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;

      const v2Body = [
        '## Overview',
        'Editable overview line above quoted marker.',
        '## Syntax',
        `Facts begin with \`${FACTS_FENCE_BEGIN}\` in markdown.`,
        'Hidden tail prose below quoted marker.',
        takesFence('Acme Example launches in May'),
        '## Facts',
        factsFence([factRow(1, 'Acme Example HQ is in Austin', 'world'), factRow(2, 'Private funding note', 'private')]),
      ].join('\n\n');
      const putV2 = await call('put_page', {
        slug,
        content: `---\ntitle: Example Page\ntype: note\n---\n\n${v2Body}`,
        expected_revision: v1Rev,
        wait_ms: 25_000,
      }, false);
      expect(putV2.isError).toBe(false);

      const revBeforeEdit = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      const editAbove = await call('edit_page', {
        slug,
        expected_revision: revBeforeEdit,
        edits: [{ old_text: 'Editable overview line above quoted marker.', new_text: 'Updated overview line above quoted marker.' }],
      }, true);
      expect({ isError: editAbove.isError, text: editAbove.text.slice(0, 300) }).toMatchObject({ isError: false });
      expect(editAbove.text).not.toContain('Hidden tail prose');
      expect(editAbove.text).not.toContain('Acme Example launches in May');
      expect(editAbove.text).not.toContain('Private funding note');
      const afterEditBody = (await readBody(slug)).truth;
      expect(afterEditBody).toContain('Updated overview line above quoted marker.');
      expect(afterEditBody).toContain('Hidden tail prose below quoted marker.');
      expect(await activeTakes(slug)).toEqual(['Acme Example launches in May']);
      expect(await activeFacts(slug)).toEqual(['Acme Example HQ is in Austin', 'Private funding note']);

      const revBeforeSec = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      const secAbove = await call('edit_page', {
        slug,
        expected_revision: revBeforeSec,
        section: { heading: 'Overview', mode: 'append', content: 'Appended overview bullet.' },
      }, true);
      expect({ isError: secAbove.isError, text: secAbove.text.slice(0, 300) }).toMatchObject({ isError: false });
      expect((await readBody(slug)).truth).toContain('Appended overview bullet.');
      expect((await readBody(slug)).truth).toContain('Hidden tail prose below quoted marker.');

      const revCurrent = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      const editBelow = await call('edit_page', {
        slug,
        expected_revision: revCurrent,
        edits: [{ old_text: 'Hidden tail prose below quoted marker.', new_text: 'Tampered' }],
      }, true);
      expect(editBelow.isError).toBe(true);
      expect((editBelow.json.code ?? editBelow.json.error)).toBe('edit_no_match');

      const secQuoted = await call('edit_page', {
        slug,
        expected_revision: revCurrent,
        section: { heading: 'Syntax', mode: 'replace', content: 'Replaced syntax.' },
      }, true);
      expect(secQuoted.isError).toBe(true);
      expect((secQuoted.json.code ?? secQuoted.json.error)).toBe('protected_fence_in_section');

      const versions = await engine.executeRaw<{ id: number; compiled_truth: string }>(
        'SELECT v.id, v.compiled_truth FROM page_versions v JOIN pages p ON p.id = v.page_id WHERE p.source_id = $1 AND p.slug = $2 ORDER BY v.id ASC',
        ['default', slug],
      );
      const v1 = versions.find(v => v.compiled_truth.includes('Initial overview paragraph.'))!;
      const v2 = versions.find(v => v.compiled_truth.includes('Editable overview line above quoted marker.'))!;
      expect(v1).toBeDefined();
      expect(v2).toBeDefined();

      const remoteRevertV1 = await call('revert_version', { slug, version_id: Number(v1.id), expected_revision: revCurrent }, true);
      expect(remoteRevertV1.isError).toBe(true);
      expect((remoteRevertV1.json.code ?? remoteRevertV1.json.error)).toBe('invalid_params');
      expect((await readBody(slug)).truth).toContain('Hidden tail prose below quoted marker.');

      const remoteRevertV2 = await call('revert_version', { slug, version_id: Number(v2.id), expected_revision: revCurrent }, true);
      expect({ isError: remoteRevertV2.isError, text: remoteRevertV2.text.slice(0, 300) }).toMatchObject({ isError: false });
      expect((await readBody(slug)).truth).toContain('Editable overview line above quoted marker.');
      expect((await readBody(slug)).truth).toContain('Hidden tail prose below quoted marker.');

      const revAfterV2 = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      const localRevertV1 = await call('revert_version', { slug, version_id: Number(v1.id), expected_revision: revAfterV2 }, false);
      expect(localRevertV1.isError).toBe(false);
      expect((await readBody(slug)).truth).toContain('Initial overview paragraph.');
    }, 90_000);

    test('8. remote append_page preserves quoted facts tail; anti-smuggling blocks fake takes after quoted facts marker and unquoting examples', async () => {
      const slug = 'notes/append-and-smuggle-example';
      await seedLocal(slug, `Intro.\n\nToken \`${FACTS_FENCE_BEGIN}\`.\n\nProtected tail line.`);
      const rev = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;

      const app = await call('append_page', { slug, text: 'Appended remote line.', expected_revision: rev, wait_ms: 25_000 }, true);
      expect({ isError: app.isError, text: app.text.slice(0, 300) }).toMatchObject({ isError: false });
      const afterAppend = (await readBody(slug)).truth;
      expect(afterAppend).toContain('Protected tail line.');
      expect(afterAppend).toContain('Appended remote line.');

      const cleanSlug = 'notes/smuggle-target-example';
      await seedLocal(cleanSlug, 'Clean starting page.');
      const cleanRev = (await engine.readPageSnapshot(cleanSlug, { sourceId: 'default' }))!.revision;
      const smuggle = await call('put_page', {
        slug: cleanSlug,
        expected_revision: cleanRev,
        content: `---\ntitle: Clean\ntype: note\n---\n\nClean.\n\`${FACTS_FENCE_BEGIN}\`\n\n${takesFence('Injected attacker take')}\n`,
        wait_ms: 25_000,
      }, true);
      expect(smuggle.isError).toBe(true);
      expect((smuggle.json.code ?? smuggle.json.error)).toBe('permission_denied');
      expect(await activeTakes(cleanSlug)).toEqual([]);

      const nulTakes = '<!--- gbrain:ta' + String.fromCharCode(0) + 'kes:begin -->';
      expect(() => preserveProtectedTakes(
        `Intro.\n\n${nulTakes}\n| 1 | forged |\n${TAKES_FENCE_END}`,
        'Intro.',
      )).toThrow(OperationError);

      const quotedStored = `Doc.\n\n\`\`\`markdown\n${factsFence([factRow(1, 'Quoted example', 'world')])}\n\`\`\`\n`;
      const unquotedIncoming = `Doc.\n\n${factsFence([factRow(1, 'Quoted example', 'world')])}\n`;
      expect(() => preserveProtectedTakes(unquotedIncoming, quotedStored)).toThrow(OperationError);
    }, 60_000);

    test('9. sync-prepare remote authority refuses quoted facts loss; local reconcile allows removing quoted facts while preserving DB takes', async () => {
      const repoDir = join(rootDir, 'sync-reconcile-repo');
      mkdirSync(join(repoDir, 'notes'), { recursive: true });
      const rel = 'notes/sync-quoted-facts-example.md';
      const syncSlug = 'notes/sync-quoted-facts-example';
      const docWithQuoted = `---\ntitle: Sync Quoted\ntype: note\n---\n\n# Sync Quoted\n\nRef \`${FACTS_FENCE_BEGIN}\`.\n\nImportant sync tail.\n`;
      writeFileSync(join(repoDir, rel), docWithQuoted);
      durableGitRepo(repoDir, [rel]);
      const syncSource = `sync-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES ($1, $1, $2)', [syncSource, repoDir]);

      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await withEnv({ GBRAIN_HOME: homeDir }, () => claimWorktree(engine, syncSource, repoDir));
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      try {
        await withEnv({ GBRAIN_HOME: homeDir }, async () => {
          await performManagedSync(engine, { sourceId: syncSource, noPull: true, noEmbed: true, noExtract: true });
        });
        const [latestReq] = await engine.executeRaw<Record<string, unknown>>(
          `SELECT * FROM persistence_requests WHERE source_id = $1 AND slug = $2 AND intent->>'kind' = 'managed_sync_import' ORDER BY created_at DESC LIMIT 1`,
          [syncSource, syncSlug],
        );
        const parseJson = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v) as Record<string, unknown>;
        const snap = (await engine.readPageSnapshot(syncSlug, { sourceId: syncSource }))!;
        const truncatedDoc = '---\ntitle: Sync Quoted\ntype: note\n---\n\n# Sync Quoted\n\nRef `\n';
        writeFileSync(join(repoDir, rel), truncatedDoc);
        const rawAuth = parseJson(latestReq!.authority);
        const rawIntent = parseJson(latestReq!.intent);
        const remoteSyncRow = {
          ...latestReq,
          request_id: randomUUID(),
          page_id: snap.page.id,
          authority: { ...rawAuth, remote: true },
          intent: { ...rawIntent, content: truncatedDoc, rawHash: sha256Hex(truncatedDoc), expected_revision: snap.revision },
        };
        await withEnv({ GBRAIN_HOME: homeDir }, async () => {
          await expect(prepareManagedSyncMutation(engine, remoteSyncRow as never, { engine: backend }, undefined, { unsaved: true }))
            .rejects.toThrow(/quotes a facts fence marker/i);
        });
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      }

      const recSlug = 'notes/reconcile-quoted-facts-example';
      await importFromContent(engine, recSlug,
        `---\ntitle: Reconcile Quoted\ntype: note\n---\n\n# Reconcile Quoted\n\nRef \`${FACTS_FENCE_BEGIN}\`.\n\n${takesFence('DB take survives reconcile')}\n`,
        { sourceId: syncSource, sourcePath: `${recSlug}.md`, noEmbed: true });
      const recSnap = (await engine.readPageSnapshot(recSlug, { sourceId: syncSource }))!;
      const cleanedFile = reconcileCanonical({ ...recSnap.page, compiled_truth: '# Reconcile Quoted\n\nCleaned prose without raw marker.' }, recSnap.tags);
      const recState = {
        path: `${recSlug}.md`,
        snapshot: recSnap,
        file: cleanedFile,
        originSourcePath: null,
        pins: { source_id: syncSource, slug: recSlug, assessment_at: new Date().toISOString() },
      } as unknown as ReconcileState;
      const reconciled = await prepareReconcileResult(engine, recState, [{ path: '/compiled_truth', action: 'take_file' }]);
      expect(reconciled.ready).toBeDefined();
      expect(reconciled.ready!.parsedPage.compiled_truth).toContain('Cleaned prose without raw marker.');
      expect(parseTakesFence(reconciled.ready!.parsedPage.compiled_truth).takes.map(t => t.claim)).toEqual(['DB take survives reconcile']);
    }, 90_000);

    test('11. ROUNDTRIP-291048: quoted-marker unchanged-save and quoted-marker one-word edit preserve protected tail, world-visible facts, and frontmatter', async () => {
      const slug = 'people/roundtrip-291048-example';
      const initialDoc = [
        '---',
        'title: Roundtrip Example',
        'type: person',
        'aliases:',
        '  - Roundtrip Old Alias',
        'company: Acme Example',
        '---',
        '',
        '# Roundtrip Example',
        '',
        'Alice Example leads the beta launch.',
        '',
        'Syntax reminder: `' + FACTS_FENCE_BEGIN + '` opens a facts fence.',
        '',
        'Hidden renewal terms below the quoted marker.',
        '',
      ].join('\n');
      expect((await call('put_page', { slug, content: initialDoc, wait_ms: 25_000 }, false)).isError).toBe(false);
      expect((await call('remember', { fact: 'Roundtrip Example ships in Q4', entity: slug, provenance: 'unit-test', visibility: 'world' }, false)).isError).toBe(false);
      expect((await call('remember', { fact: 'Roundtrip Example private board terms', entity: slug, provenance: 'unit-test', visibility: 'private' }, false)).isError).toBe(false);

      const readPageMeta = async () => {
        const [row] = await engine.executeRaw<{ title: string; frontmatter: Record<string, unknown> | string; compiled_truth: string }>(
          'SELECT title, frontmatter, compiled_truth FROM pages WHERE source_id = $1 AND slug = $2',
          ['default', slug],
        );
        const fm = typeof row!.frontmatter === 'string' ? JSON.parse(row!.frontmatter) : row!.frontmatter;
        return { title: row!.title, frontmatter: fm as Record<string, unknown>, truth: row!.compiled_truth };
      };

      const beforeMeta = await readPageMeta();
      const got = await call('get_page', { slug, include_content: true }, true);
      expect(got.isError).toBe(false);
      const readContent = String(got.json.content);
      const rev = String(got.json.revision);

      // (a) quoted-marker unchanged-save across put_page, commit_page_upload, and capture:
      // zero tail truncation, zero frontmatter/title corruption, zero retired world-visible facts.
      const putUnchanged = await call('put_page', { slug, content: readContent, expected_revision: rev, wait_ms: 25_000 }, true);
      expect(putUnchanged.isError).toBe(true);
      expect((putUnchanged.json.code ?? putUnchanged.json.error)).toBe('invalid_params');

      const uploadBytes = Buffer.byteLength(readContent, 'utf8');
      const uploadSha = sha256Hex(readContent);
      const begun = await call('begin_page_upload', {
        slug,
        mode: 'replace',
        total_bytes: uploadBytes,
        sha256: uploadSha,
        expected_revision: rev,
        request_id: randomUUID(),
      }, true);
      expect(begun.isError).toBe(false);
      const uploadId = String(begun.json.upload_id);
      expect((await call('upload_page_part', { upload_id: uploadId, part: 0, text: readContent, part_sha256: uploadSha }, true)).isError).toBe(false);
      const commitUnchanged = await call('commit_page_upload', { upload_id: uploadId, wait_ms: 25_000 }, true);
      expect(commitUnchanged.isError).toBe(true);
      expect((commitUnchanged.json.code ?? commitUnchanged.json.error)).toBe('invalid_params');

      const capUnchanged = await call('capture', { slug, content: readContent, expected_revision: rev }, true);
      expect(capUnchanged.isError).toBe(true);
      expect((capUnchanged.json.code ?? capUnchanged.json.error)).toBe('invalid_params');

      // Row 5 disclosure check: remote get_page must never disclose hidden tail or private fact.
      expect(readContent).not.toContain('Hidden renewal terms below the quoted marker.');
      expect(readContent).not.toContain('Roundtrip Example private board terms');
      // Verify UNDERLYING STORED ORIGINAL in DB directly (not via sanitized remote read).
      expect(await readPageMeta()).toEqual(beforeMeta);
      expect(await activeFacts(slug)).toEqual(['Roundtrip Example ships in Q4', 'Roundtrip Example private board terms']);

      // (b) quoted-marker one-word edit:
      // truncated put_page / commit_page_upload with one-word edit refuses to drop hidden tail,
      // while edit_page lands the one-word edit cleanly above the quoted marker preserving tail + facts + frontmatter.
      const oneWordTruncated = readContent.replace('beta', 'gamma');
      const putOneWord = await call('put_page', { slug, content: oneWordTruncated, expected_revision: rev, wait_ms: 25_000 }, true);
      expect(putOneWord.isError).toBe(true);
      expect((putOneWord.json.code ?? putOneWord.json.error)).toBe('invalid_params');
      expect(await readPageMeta()).toEqual(beforeMeta);

      // Row 2 + Row 4: 3 consecutive remote one-word edit cycles above the quoted marker;
      // verify raw DB original after every cycle and zero disclosure on edit_page responses.
      let curWord = 'beta';
      for (const nextWord of ['gamma', 'delta', 'epsilon']) {
        const curRev = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        const ed = await call('edit_page', {
          slug,
          expected_revision: curRev,
          edits: [{ old_text: `Alice Example leads the ${curWord} launch.`, new_text: `Alice Example leads the ${nextWord} launch.` }],
        }, true);
        expect({ isError: ed.isError, text: ed.text.slice(0, 300) }).toMatchObject({ isError: false });
        expect(ed.text).not.toContain('Hidden renewal terms below the quoted marker.');
        expect(ed.text).not.toContain('Roundtrip Example private board terms');
        const afterMeta = await readPageMeta();
        expect(afterMeta.title).toBe('Roundtrip Example');
        expect(afterMeta.frontmatter.aliases).toEqual(['Roundtrip Old Alias']);
        expect(afterMeta.frontmatter.company).toBe('Acme Example');
        expect(afterMeta.truth).toContain(`Alice Example leads the ${nextWord} launch.`);
        expect(afterMeta.truth).toContain('Hidden renewal terms below the quoted marker.');
        expect(await activeFacts(slug)).toEqual(['Roundtrip Example ships in Q4', 'Roundtrip Example private board terms']);
        curWord = nextWord;
      }
    }, 90_000);

    test('10. legitimate controls: local writes succeed, normal remote facts round-trip succeeds, takes control refuses, and live malformed fences keep target_fence_malformed', async () => {
      const localSlug = 'notes/local-override-quoted-example';
      await seedLocal(localSlug, `See \`${FACTS_FENCE_BEGIN}\`.\n\nOld tail.`);
      const localRev = (await engine.readPageSnapshot(localSlug, { sourceId: 'default' }))!.revision;
      const localPut = await call('put_page', {
        slug: localSlug,
        content: '---\ntitle: Example Page\ntype: note\n---\n\nClean replacement written locally.\n',
        expected_revision: localRev,
        wait_ms: 25_000,
      }, false);
      expect(localPut.isError).toBe(false);
      expect((await readBody(localSlug)).truth).toBe('Clean replacement written locally.');

      const bobSlug = 'people/bob-example';
      await seedLocal(bobSlug, 'Bob Example works at Acme Example.', 'person', 'Bob Example');
      expect((await call('remember', { fact: 'Bob Example prefers tea', entity: bobSlug, provenance: 'unit-test', visibility: 'world' }, false)).isError).toBe(false);
      expect((await call('remember', { fact: 'Bob Example private salary band', entity: bobSlug, provenance: 'unit-test', visibility: 'private' }, false)).isError).toBe(false);
      const bobEdit = await remoteRoundTripPut(bobSlug, c => c.replace('Bob Example works at Acme Example.', 'Bob Example leads engineering at Acme Example.'));
      expect(bobEdit.isError).toBe(false);
      expect((await readBody(bobSlug)).truth).toContain('Bob Example leads engineering at Acme Example.');
      expect(await activeFacts(bobSlug)).toEqual(['Bob Example prefers tea', 'Bob Example private salary band']);

      const takesCtrlSlug = 'notes/quoted-takes-control-example';
      await seedLocal(takesCtrlSlug, `Takes open with \`${TAKES_FENCE_BEGIN}\`.\n\nHidden takes prose.`);
      const takesOut = await remoteRoundTripPut(takesCtrlSlug);
      expect(takesOut.isError).toBe(true);
      expect(takesOut.code).toBe('invalid_params');
      expect((await readBody(takesCtrlSlug)).truth).toContain('Hidden takes prose.');

      const malSlug = 'people/live-malformed-control-example';
      await engine.setConfig('fences.normalize', 'false');
      try {
        await importFromContent(engine, malSlug,
          `---\ntitle: Live Malformed\ntype: person\n---\n\n# Live Malformed\n\n${factsFence([factRow(1, 'Public one', 'world')])}\n\n${FACTS_FENCE_BEGIN}\n| broken header\n`,
          { sourceId: 'default', noEmbed: true });
        const malRev = (await engine.readPageSnapshot(malSlug, { sourceId: 'default' }))!.revision;
        const malPut = await call('put_page', {
          slug: malSlug,
          content: `---\ntitle: Live Malformed\ntype: person\n---\n\n# Live Malformed\n\n${factsFence([factRow(1, 'Public one', 'world')])}\n`,
          expected_revision: malRev,
          wait_ms: 25_000,
        }, true);
        expect(malPut.isError).toBe(true);
        expect(malPut.text).toContain('target_fence_malformed');

        const malEdit = await call('edit_page', {
          slug: malSlug,
          expected_revision: malRev,
          edits: [{ old_text: '# Live Malformed', new_text: '# Edited' }],
        }, true);
        expect(malEdit.isError).toBe(true);
        expect(malEdit.text).toMatch(/target_fence_malformed|malformed/i);
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }

      expect(parseFactsFence(`Doc \`${FACTS_FENCE_BEGIN}\`.\n`).warnings).toEqual([]);
    }, 90_000);

    test('12. review regressions: takes splice stays outside code fences, legacy Fence #1 with quoted marker/takes:end refuses, and local edit_page protects downstream live fences', async () => {
      // 12a (Specialist #1): live takes fence before an unpaired quoted facts begin marker inside a fenced code block
      // and inside an inline code span — exact-tail preservation must re-insert takes OUTSIDE markdown code.
      const fencedStored = `Intro.\n\n${takesFence('Active take before fenced quote')}\n\n\`\`\`markdown\n${FACTS_FENCE_BEGIN}\n\`\`\`\n\nTail prose.`;
      const fencedIncoming = `Updated.\n\n\`\`\`markdown\n${FACTS_FENCE_BEGIN}\n\`\`\`\n\nTail prose.`;
      const fencedOut = preserveProtectedTakes(fencedIncoming, fencedStored);
      expect(parseTakesFence(fencedOut).takes).toHaveLength(1);
      expect(fencedOut).toContain(`\`\`\`markdown\n${FACTS_FENCE_BEGIN}\n\`\`\``);
      expect(fencedOut).toContain('Updated.');
      expect(fencedOut).toContain('Tail prose.');

      const inlineStored = `Intro.\n\n${takesFence('Active take before inline quote')}\n\nQuote \`${FACTS_FENCE_BEGIN}\` inline.\n\nTail prose.`;
      const inlineIncoming = `Updated.\n\nQuote \`${FACTS_FENCE_BEGIN}\` inline.\n\nTail prose.`;
      const inlineOut = preserveProtectedTakes(inlineIncoming, inlineStored);
      expect(parseTakesFence(inlineOut).takes).toHaveLength(1);
      expect(inlineOut).toContain(`Quote \`${FACTS_FENCE_BEGIN}\` inline.`);

      // Red-Team P2 #1: prepending a mispaired code fence above a quoted facts tail MUST refuse instead of
      // splicing live takes inside a code block where a follow-up edit could neutralize them.
      const mispairedStored = `## Docs\n\n${takesFence('Protected take')}\n\n\`\`\`markdown\nExample: \`${FACTS_FENCE_BEGIN}\`\n\`\`\``;
      const mispairedIncoming = `## Docs\n\n\`\`\`markdown\nouter\n\`\`\`ts\ninner\n\`\`\`\n\n\`\`\`markdown\nExample: \`${FACTS_FENCE_BEGIN}\`\n\`\`\``;
      expect(() => preserveProtectedTakes(mispairedIncoming, mispairedStored)).toThrow(/quotes a facts fence marker/i);

      // Specialist P3 #2: retaining takes verbatim before a preserved tail inside a newly introduced mispaired fence MUST refuse.
      const mispairedRetained = `## Docs\n\n\`\`\`markdown\n${takesFence('Protected take')}\n\`\`\`ts\ninner\n\`\`\`\n\n\`\`\`markdown\nExample: \`${FACTS_FENCE_BEGIN}\`\n\`\`\``;
      expect(() => preserveProtectedTakes(mispairedRetained, mispairedStored)).toThrow(/scoped takes operations/i);

      // Red-Team P3 #1: single closed code block quoting BOTH takes example and unpaired facts begin marker must keep
      // full-document read=false (refusing omission instead of promoting example takes, allowing verbatim append/edit),
      // and a quoted takes example cannot be promoted to live takes by unquoting.
      const sharedQuotedStored = `## Docs\n\n\`\`\`markdown\n${takesFence('Example quoted take')}\n\n${FACTS_FENCE_BEGIN}\n\`\`\``;
      const sharedOmitTakes = `## Docs updated\n\n\`\`\`markdown\n${FACTS_FENCE_BEGIN}\n\`\`\``;
      expect(() => preserveProtectedTakes(sharedOmitTakes, sharedQuotedStored)).toThrow(/quotes a takes fence/i);
      expect(preserveProtectedTakes(`${sharedQuotedStored}\n\nAppended line.`, sharedQuotedStored, { allowAppend: true })).toContain('Appended line.');
      expect(preserveProtectedTakes(sharedQuotedStored.replace('## Docs', '## Docs Edited'), sharedQuotedStored)).toContain('## Docs Edited');
      const quotedOnlyTakes = `## Docs\n\n\`\`\`markdown\n${takesFence('Quoted only take')}\n\`\`\``;
      expect(() => preserveProtectedTakes(`## Docs\n\n${takesFence('Quoted only take')}`, quotedOnlyTakes)).toThrow(/scoped takes operations/i);

      // Red-Team P2 #2: holding page (memory/unattributed) with entity column and legacy second fence holding
      // an inline-quoted facts begin marker must pass { slug } so preserveProtectedTakes does not falsely delegate.
      const holdingSlug = 'memory/unattributed';
      const holdingDoc = [
        '---',
        'title: Unattributed',
        'type: note',
        '---',
        '',
        '# Unattributed',
        '',
        FACTS_FENCE_BEGIN,
        '| # | Entity | Claim | Visibility | Recorded | Source |',
        '|---|---|---|---|---|---|',
        '| 1 | people/alice-example | First holding row | world | 2026-01-01 | test |',
        FACTS_FENCE_END,
        '',
        FACTS_FENCE_BEGIN,
        '| # | Entity | Claim | Visibility | Recorded | Source |',
        '|---|---|---|---|---|---|',
        `| 2 | people/alice-example | Quoted \`${FACTS_FENCE_BEGIN}\` row | world | 2026-01-01 | test |`,
        FACTS_FENCE_END,
        '',
        'Hidden holding tail prose.',
        '',
      ].join('\n');
      await engine.setConfig('fences.normalize', 'false');
      try {
        await importFromContent(engine, holdingSlug, holdingDoc, { sourceId: 'default', noEmbed: true });
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }
      const holdingBefore = await readBody(holdingSlug);
      const holdingPut = await remoteRoundTripPut(holdingSlug, c => c.replace('# Unattributed', '# Unattributed Edited'));
      expect(holdingPut.isError).toBe(true);
      expect((await readBody(holdingSlug)).truth).toBe(holdingBefore.truth);

      // 12b (Red-Team #2): legacy multi-facts-fence page where Fence #1 contains a backtick-quoted facts begin
      // or a stray takes:end marker — parseAllFactsFencesFor emits warnings: [], so preserveProtectedTakes MUST
      // NOT delegate away refusal and silently drop hidden prose and Fence #2.
      for (const [tag, innerNoise] of [
        ['quoted-begin-in-fence1', `| 1 | See \`${FACTS_FENCE_BEGIN}\` | world | 2026-01-01 | test |`],
        ['stray-takes-end-in-fence1', `| 1 | Note ${TAKES_FENCE_END} here | world | 2026-01-01 | test |`],
      ] as const) {
        const slug = `people/legacy-multi-${tag}-example`;
        const doc = [
          '---',
          'title: Legacy Multi',
          'type: person',
          '---',
          '',
          '# Legacy Multi',
          '',
          FACTS_FENCE_BEGIN,
          '| # | Claim | Visibility | Recorded | Source |',
          '|---|---|---|---|---|',
          innerNoise,
          FACTS_FENCE_END,
          '',
          'Secret tail prose between fences.',
          '',
          factsFence([factRow(2, 'Second fence world claim', 'world')]),
          '',
        ].join('\n');
        await engine.setConfig('fences.normalize', 'false');
        try {
          await importFromContent(engine, slug, doc, { sourceId: 'default', noEmbed: true });
        } finally {
          await engine.setConfig('fences.normalize', 'true');
        }
        const before = await readBody(slug);
        const putRes = await remoteRoundTripPut(slug, c => c.replace('# Legacy Multi', '# Legacy Multi Edited'));
        expect(putRes.isError).toBe(true);
        expect((await readBody(slug)).truth).toBe(before.truth);
      }

      // 12c (Red-Team #3 + Specialist P2 #1/#2): local (remote=false) edit_page on a page with an UNPAIRED
      // quoted facts begin marker (including mid-line backticks on the same line) above live facts and takes
      // fences MUST still refuse mutating/wiping the downstream live fences.
      const localEditSlug = 'notes/local-edit-past-quoted-example';
      const localBody = [
        '## Docs',
        '',
        `Example: \`${FACTS_FENCE_BEGIN}\` \`\`\``,
        '',
        '## Live Section',
        '',
        'Editable prose above live fences.',
        '',
        factsFence([
          factRow(1, 'Local world claim', 'world'),
          factRow(2, 'Local private claim', 'private'),
        ]),
        '',
        takesFence('Local protected take'),
        '',
        '```',
      ].join('\n');
      await seedLocal(localEditSlug, localBody);
      const rev = (await engine.readPageSnapshot(localEditSlug, { sourceId: 'default' }))!.revision;

      const badLocalEdit = await call('edit_page', {
        slug: localEditSlug,
        expected_revision: rev,
        edits: [{ old_text: 'Local protected take', new_text: 'Tampered take' }],
      }, false);
      expect(badLocalEdit.isError).toBe(true);
      expect(badLocalEdit.text).toMatch(/edit_protected_span|protected/i);

      const goodLocalEdit = await call('edit_page', {
        slug: localEditSlug,
        expected_revision: rev,
        edits: [{ old_text: 'Editable prose above live fences.', new_text: 'Updated prose above live fences.' }],
      }, false);
      expect(goodLocalEdit.isError).toBe(false);
      const afterLocal = await readBody(localEditSlug);
      expect(afterLocal.truth).toContain('Updated prose above live fences.');
      expect(afterLocal.truth).toContain('Local private claim');
      expect(parseTakesFence(afterLocal.truth).takes).toHaveLength(1);

      // Paired quoted markers above a section holding live fences: local section replace MUST refuse protected_fence_in_section.
      const localSecSlug = 'notes/local-section-past-quoted-example';
      await seedLocal(localSecSlug, [
        '## Docs',
        '',
        `Example: \`${FACTS_FENCE_BEGIN}\` and \`${FACTS_FENCE_END}\`.`,
        '',
        '## Live Section',
        '',
        'Section body.',
        '',
        takesFence('Protected section take'),
      ].join('\n'));
      const secRev = (await engine.readPageSnapshot(localSecSlug, { sourceId: 'default' }))!.revision;
      const badLocalSection = await call('edit_page', {
        slug: localSecSlug,
        expected_revision: secRev,
        section: { heading: '## Live Section', mode: 'replace', content: 'Wiped section body.' },
      }, false);
      expect(badLocalSection.isError).toBe(true);
      expect(badLocalSection.text).toMatch(/protected_fence_in_section|protected/i);

      // P3 (Specialist #1, Targeted #1, Red-Team #2): local edit_page MUST keep downstream live fences non-editable
      // both (a) after inline-quoted marker + unclosed ``` fence and (b) when a live facts fence contains an
      // inline-quoted end marker in row 1 after either a prior mispaired fence or mid-line backticks.
      const unclosedLiveSlug = 'notes/local-unclosed-live-fences-example';
      await seedLocal(unclosedLiveSlug, [
        '## Docs',
        '',
        `Example: \`${FACTS_FENCE_BEGIN}\``,
        '',
        '```',
        '',
        '## Live Tail',
        '',
        factsFence([factRow(1, 'Unclosed live private fact', 'private')]),
        '',
        takesFence('Unclosed live take'),
      ].join('\n'));
      const unclosedRev = (await engine.readPageSnapshot(unclosedLiveSlug, { sourceId: 'default' }))!.revision;
      const badUnclosedEdit = await call('edit_page', {
        slug: unclosedLiveSlug,
        expected_revision: unclosedRev,
        edits: [{ old_text: 'Unclosed live take', new_text: 'Wiped take' }],
      }, false);
      expect(badUnclosedEdit.isError).toBe(true);
      expect(badUnclosedEdit.text).toMatch(/edit_protected_span|protected/i);
      const badUnclosedSec = await call('edit_page', {
        slug: unclosedLiveSlug,
        expected_revision: unclosedRev,
        section: { heading: '## Docs', mode: 'replace', content: 'Wiped section.' },
      }, false);
      expect(badUnclosedSec.isError).toBe(true);
      expect(badUnclosedSec.text).toMatch(/protected_fence_in_section|protected/i);

      const quotedEndSlug = 'notes/local-quoted-end-after-offset-example';
      await seedLocal(quotedEndSlug, [
        '```markdown',
        '```ts',
        '```',
        '',
        `Note: \`${FACTS_FENCE_BEGIN}\` \`\`\`markdown`,
        '',
        factsFence([
          factRow(1, `Mentions \`${FACTS_FENCE_END}\` inline`, 'private'),
          factRow(2, 'Private row two after quoted end', 'private'),
        ]),
      ].join('\n'));
      const quotedEndRev = (await engine.readPageSnapshot(quotedEndSlug, { sourceId: 'default' }))!.revision;
      const badQuotedEndEdit = await call('edit_page', {
        slug: quotedEndSlug,
        expected_revision: quotedEndRev,
        edits: [{ old_text: 'Private row two after quoted end', new_text: 'Tampered row two' }],
      }, false);
      expect(badQuotedEndEdit.isError).toBe(true);
      expect(badQuotedEndEdit.text).toMatch(/edit_protected_span|protected/i);
    }, 90_000);
  });
}
