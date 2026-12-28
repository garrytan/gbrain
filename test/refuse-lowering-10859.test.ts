/**
 * #10859: opt-in refuse_lowering: true on put_page, edit_page, append_page and put_pages.
 *
 * 1. Protects: a caller passing refuse_lowering: true refuses with trust_lowering_refused inside the write transaction
 *    whenever the write would lower the stored page's trust_tier (including a TOCTOU confirm between prepare and commit
 *    that does not change knowledge_revision), leaving the page, page_versions and trust_proposals untouched. Omitting
 *    refuse_lowering (or passing false) preserves existing lowering + lower_page proposal behavior.
 * 2. Fails when: a refuse_lowering: true write overwrites a user_confirmed or operator_curated page, creates a version
 *    or trust_proposal, misses segmented edit_page/append_page, fails to isolate per-page refusals in put_pages, or
 *    misses a confirm that raced ahead of publication.
 * 3. Repo-less PGLite and Postgres via testBackends(), exercising remote MCP dispatch (remote: true) and trusted local.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(180_000);

const LARGE = 'Long body paragraph to force segmented storage above one mebibyte. '.repeat(17_000);

const md = (title: string, body: string, extra = '') =>
  `---\ntype: note\ntitle: ${title}\n${extra}---\n\n# ${title}\n\n${body}\n`;

for (const backend of testBackends()) describe(`[${backend}] #10859 refuse_lowering write guard`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-10859-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
    await engine.executeRaw("INSERT INTO config (key, value) VALUES ('write_gate.agent_mode', 'off') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
  }, 180_000);

  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await close?.();
    resetGateway();
    rmSync(home, { recursive: true, force: true });
  }, 120_000);

  beforeEach(() => { resetGateway(); });

  async function callOp(op: string, params: Record<string, unknown>, remote = true): Promise<{ isError: boolean; body: Record<string, any> }> {
    return withEnv({ GBRAIN_HOME: home }, async () => {
      if (remote) {
        const reg = await registerLocalWriter(engine, 'stdio', { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: null } as never);
        const ctx = { remote: true, config: { engine: engine.kind }, sourceId: 'default', logger: { info() {}, warn() {}, error() {} },
          auth: { token: 'fixture', clientId: 'curator-agent-example', scopes: ['read', 'write'], sourceId: 'default' }, inboundFrameBytes: 4 * 1024 ** 2 } as never;
        const out = await withVerifiedLocalRegistration(engine, reg, () => dispatchToolCall(engine, op, params, ctx)) as { isError?: boolean; content: Array<{ text: string }> };
        const raw = out.content[0]?.text ?? '';
        let body: Record<string, any>;
        try { body = JSON.parse(raw) as Record<string, any>; } catch { body = { text: raw }; }
        return { isError: out.isError === true, body };
      }
      const ctx = { remote: false, config: { engine: engine.kind }, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never;
      const out = await dispatchToolCall(engine, op, params, ctx) as { isError?: boolean; content: Array<{ text: string }> };
      const raw = out.content[0]?.text ?? '';
      let body: Record<string, any>;
      try { body = JSON.parse(raw) as Record<string, any>; } catch { body = { text: raw }; }
      return { isError: out.isError === true, body };
    });
  }

  async function seedPage(slug: string, tier: 'user_confirmed' | 'operator_curated' | 'agent_written' | 'unknown', body = 'Initial body.') {
    await importFromContent(engine, slug, md('Canon Note', body), { sourceId: 'default', noEmbed: true });
    await engine.transaction(async tx => {
      if (tier !== 'unknown') {
        await withTrustPromotion(tx, tier, async () => {
          await tx.executeRaw('UPDATE pages SET trust_tier = $2 WHERE source_id = $1 AND slug = $3', ['default', tier, slug]);
        });
      }
    });
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    return snap;
  }

  async function pageState(slug: string) {
    const [row] = await engine.executeRaw<{ id: number; trust_tier: string; compiled_truth: string; knowledge_revision: string; body_storage: string }>(
      'SELECT id, trust_tier, compiled_truth, knowledge_revision::text AS knowledge_revision, body_storage FROM pages WHERE source_id = $1 AND slug = $2',
      ['default', slug]);
    const [vers] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM page_versions WHERE page_id = $1', [row!.id]);
    const [props] = await engine.executeRaw<{ n: number }>(
      "SELECT count(*)::int AS n FROM trust_proposals WHERE target_table = 'pages' AND target_id = $1 AND action = 'lower_page'", [row!.id]);
    return { tier: row!.trust_tier, body: row!.compiled_truth, revision: row!.knowledge_revision, storage: row!.body_storage, versions: vers!.n, proposals: props!.n };
  }

  test('put_page refuse_lowering: true refuses lowering user_confirmed and operator_curated with zero side effects', async () => {
    for (const tier of ['user_confirmed', 'operator_curated'] as const) {
      const slug = `notes/refuse-put-${tier}-${randomUUID().slice(0, 8)}`;
      const snap = await seedPage(slug, tier, 'Owner verified truth.');
      const before = await pageState(slug);
      const res = await callOp('put_page', {
        slug, content: md('Canon Note', 'Curator attempted rewrite.'),
        expected_revision: snap.revision, request_id: randomUUID(), refuse_lowering: true,
      });
      expect(res.isError).toBe(true);
      expect(res.body.code ?? res.body.error).toBe('trust_lowering_refused');
      expect(res.body.write_error).toBe('trust_lowering_refused');
      expect(JSON.parse(res.body.detail)).toEqual({ stored_tier: tier, writer_tier: 'agent_written' });
      expect(res.body.why).toBeTruthy();
      expect(res.body.docs).toContain('docs/guides/memory-trust.md#scoped-status-updates');
      expect(res.body.suggestion).not.toMatch(/without\s+refuse_lowering/i);
      expect(res.body.fix).toMatchObject({ actor: 'agent', next: 'run', mcp: { tool: 'get_page', arguments: { slug, source_id: 'default' } } });
      const after = await pageState(slug);
      expect(after).toEqual(before);
    }
  });

  test('put_page without refuse_lowering keeps existing lowering + lower_page proposal behavior', async () => {
    const slug = `notes/default-lower-${randomUUID().slice(0, 8)}`;
    const snap = await seedPage(slug, 'user_confirmed', 'Owner verified truth.');
    const res = await callOp('put_page', {
      slug, content: md('Canon Note', 'Curator rewrite without guard.'),
      expected_revision: snap.revision, request_id: randomUUID(),
    });
    expect(res.isError).toBe(false);
    expect(res.body.trust_lowered).toBeDefined();
    const after = await pageState(slug);
    expect(after.tier).toBe('agent_written');
    expect(after.proposals).toBe(1);
  });

  test('put_page refuse_lowering: true allows writes that do not lower tier (agent_written, unknown, new page, exact noop) and refuses tool_output on agent_written', async () => {
    for (const tier of ['agent_written', 'unknown'] as const) {
      const slug = `notes/allow-put-${tier}-${randomUUID().slice(0, 8)}`;
      const snap = await seedPage(slug, tier, 'Original text.');
      const res = await callOp('put_page', {
        slug, content: md('Canon Note', 'Updated text.'),
        expected_revision: snap.revision, request_id: randomUUID(), refuse_lowering: true,
      });
      expect(res.isError).toBe(false);
      expect((await pageState(slug)).body).toContain('Updated text.');
    }

    // New page creation succeeds with refuse_lowering: true
    const createdSlug = `notes/new-refuse-lowering-${randomUUID().slice(0, 8)}`;
    const created = await callOp('put_page', {
      slug: createdSlug, content: md('Brand New', 'Created cleanly.'),
      request_id: randomUUID(), refuse_lowering: true,
    });
    expect(created.isError).toBe(false);

    // Exact no-op on user_confirmed does not write or lower
    const noopSlug = `notes/noop-confirmed-${randomUUID().slice(0, 8)}`;
    const noopSnap = await seedPage(noopSlug, 'user_confirmed', 'Exact same body.');
    const noopBefore = await pageState(noopSlug);
    const noopRes = await callOp('put_page', {
      slug: noopSlug, content: md('Canon Note', 'Exact same body.'),
      expected_revision: noopSnap.revision, request_id: randomUUID(), refuse_lowering: true,
    });
    expect(noopRes.isError).toBe(false);
    expect(noopRes.body.status).toBe('skipped');
    expect(await pageState(noopSlug)).toEqual(noopBefore);

    // tool_output (external_untrusted) on agent_written lowers tier -> refused
    const taintSlug = `notes/taint-refuse-${randomUUID().slice(0, 8)}`;
    const taintSnap = await seedPage(taintSlug, 'agent_written', 'Agent truth.');
    const taintBefore = await pageState(taintSlug);
    const taintRes = await callOp('put_page', {
      slug: taintSlug, content: md('Canon Note', 'External text.'),
      expected_revision: taintSnap.revision, request_id: randomUUID(), content_origin: 'tool_output', refuse_lowering: true,
    });
    expect(taintRes.isError).toBe(true);
    expect(taintRes.body.code ?? taintRes.body.error).toBe('trust_lowering_refused');
    expect(await pageState(taintSlug)).toEqual(taintBefore);
  });

  test('edit_page and append_page honor refuse_lowering: true on both inline and segmented pages', async () => {
    for (const large of [false, true]) {
      const base = large ? `Target line.\n\n${LARGE}` : 'Target line.';
      const editSlug = `notes/edit-${large ? 'seg' : 'in'}-${randomUUID().slice(0, 8)}`;
      const editSnap = await seedPage(editSlug, 'user_confirmed', base);
      const editBefore = await pageState(editSlug);
      if (large) expect(editBefore.storage).toBe('segmented');
      const editRes = await callOp('edit_page', {
        slug: editSlug, expected_revision: editSnap.revision, request_id: randomUUID(), refuse_lowering: true,
        edits: [{ old_text: 'Target line.', new_text: 'Agent changed line.' }],
      });
      expect(editRes.isError).toBe(true);
      expect(editRes.body.code ?? editRes.body.error).toBe('trust_lowering_refused');
      expect(await pageState(editSlug)).toEqual(editBefore);

      const appSlug = `notes/append-${large ? 'seg' : 'in'}-${randomUUID().slice(0, 8)}`;
      const appSnap = await seedPage(appSlug, 'operator_curated', base);
      const appBefore = await pageState(appSlug);
      if (large) expect(appBefore.storage).toBe('segmented');
      const appRes = await callOp('append_page', {
        slug: appSlug, text: 'Appended by agent.', expected_revision: appSnap.revision,
        request_id: randomUUID(), refuse_lowering: true,
      });
      expect(appRes.isError).toBe(true);
      expect(appRes.body.code ?? appRes.body.error).toBe('trust_lowering_refused');
      expect(await pageState(appSlug)).toEqual(appBefore);

      // Same ops succeed on agent_written page
      const okSlug = `notes/ok-app-${large ? 'seg' : 'in'}-${randomUUID().slice(0, 8)}`;
      const okSnap = await seedPage(okSlug, 'agent_written', base);
      const okEdit = await callOp('edit_page', {
        slug: okSlug, expected_revision: okSnap.revision, request_id: randomUUID(), refuse_lowering: true,
        edits: [{ old_text: 'Target line.', new_text: 'Updated target line.' }],
      });
      expect(okEdit.isError).toBe(false);
      const okApp = await callOp('append_page', {
        slug: okSlug, text: 'Appended safely.', request_id: randomUUID(), refuse_lowering: true,
      });
      expect(okApp.isError).toBe(false);
    }
  });

  test('put_pages supports per-page and batch-level refuse_lowering: true', async () => {
    const confirmed = `notes/batch-confirmed-${randomUUID().slice(0, 8)}`;
    const agent = `notes/batch-agent-${randomUUID().slice(0, 8)}`;
    const cSnap = await seedPage(confirmed, 'user_confirmed', 'Keep me.');
    const aSnap = await seedPage(agent, 'agent_written', 'Update me.');
    const cBefore = await pageState(confirmed);

    const res = await callOp('put_pages', {
      request_id: randomUUID(),
      pages: [
        { slug: confirmed, content: md('Canon Note', 'Overwrite attempt.'), expected_revision: cSnap.revision, refuse_lowering: true },
        { slug: agent, content: md('Canon Note', 'Updated in batch.'), expected_revision: aSnap.revision, refuse_lowering: true },
      ],
    });
    expect(res.isError).toBe(false);
    expect(res.body.counts).toMatchObject({ total: 2, committed: 1, failed: 1 });
    expect(res.body.pages[0]).toMatchObject({
      slug: confirmed,
      state: 'failed',
      error: {
        code: 'trust_lowering_refused',
        write_error: 'trust_lowering_refused',
        docs: 'docs/guides/memory-trust.md#scoped-status-updates',
        fix: { actor: 'agent', next: 'run', mcp: { tool: 'get_page', arguments: { slug: confirmed, source_id: 'default' } } },
      },
    });
    expect(JSON.parse(res.body.pages[0].error.detail)).toEqual({ stored_tier: 'user_confirmed', writer_tier: 'agent_written' });
    expect(res.body.pages[1]).toMatchObject({ slug: agent, state: 'committed' });
    expect(await pageState(confirmed)).toEqual(cBefore);
    expect((await pageState(agent)).body).toContain('Updated in batch.');

    // Batch-level refuse_lowering: true applies to pages omitting it, while explicit refuse_lowering: false overrides
    const curated = `notes/batch-curated-${randomUUID().slice(0, 8)}`;
    const kSnap = await seedPage(curated, 'operator_curated', 'Owner note.');
    const kBefore = await pageState(curated);
    const b2 = await callOp('put_pages', {
      request_id: randomUUID(),
      refuse_lowering: true,
      pages: [
        { slug: curated, content: md('Canon Note', 'Blocked by batch default.'), expected_revision: kSnap.revision },
        { slug: confirmed, content: md('Canon Note', 'Explicit opt-out lowers.'), expected_revision: cSnap.revision, refuse_lowering: false },
      ],
    });
    expect(b2.isError).toBe(false);
    expect(b2.body.counts).toMatchObject({ total: 2, committed: 1, failed: 1 });
    expect(b2.body.pages[0]).toMatchObject({ slug: curated, state: 'failed', error: { code: 'trust_lowering_refused' } });
    expect(b2.body.pages[1]).toMatchObject({ slug: confirmed, state: 'committed' });
    expect(await pageState(curated)).toEqual(kBefore);

    // Non-boolean refuse_lowering is rejected as invalid_params
    const bad = await callOp('put_page', { slug: agent, content: md('Bad', 'x'), request_id: randomUUID(), refuse_lowering: 'yes' });
    expect(bad.isError).toBe(true);
    expect(bad.body.code ?? bad.body.error).toBe('invalid_params');
  });

  test('local CLI put_page (agent_written channel) with refuse_lowering: true refuses on user_confirmed and operator_curated, and succeeds on agent_written', async () => {
    const confirmed = `notes/local-confirmed-${randomUUID().slice(0, 8)}`;
    const curated = `notes/local-curated-${randomUUID().slice(0, 8)}`;
    const agent = `notes/local-agent-${randomUUID().slice(0, 8)}`;
    const cSnap = await seedPage(confirmed, 'user_confirmed', 'Confirmed.');
    const uSnap = await seedPage(curated, 'operator_curated', 'Curated.');
    const aSnap = await seedPage(agent, 'agent_written', 'Agent.');
    const cBefore = await pageState(confirmed);
    const uBefore = await pageState(curated);

    const r1 = await callOp('put_page', { slug: confirmed, content: md('Canon Note', 'Local overwrite.'), expected_revision: cSnap.revision, request_id: randomUUID(), refuse_lowering: true }, false);
    expect(r1.isError).toBe(true);
    expect(r1.body.code ?? r1.body.error).toBe('trust_lowering_refused');
    expect(await pageState(confirmed)).toEqual(cBefore);

    const r2 = await callOp('put_page', { slug: curated, content: md('Canon Note', 'Local overwrite curated.'), expected_revision: uSnap.revision, request_id: randomUUID(), refuse_lowering: true }, false);
    expect(r2.isError).toBe(true);
    expect(r2.body.code ?? r2.body.error).toBe('trust_lowering_refused');
    expect(await pageState(curated)).toEqual(uBefore);

    const r3 = await callOp('put_page', { slug: agent, content: md('Canon Note', 'Local agent update.'), expected_revision: aSnap.revision, request_id: randomUUID(), refuse_lowering: true }, false);
    expect(r3.isError).toBe(false);
    expect((await pageState(agent)).body).toContain('Local agent update.');
  });

  test('TOCTOU: confirming a page between prepare and validate(tx) without bumping knowledge_revision still refuses inside the transaction', async () => {
    const { preparePageMutation } = await import('../src/core/persistence/page-prepare.ts');
    const slug = `notes/toctou-confirm-${randomUUID().slice(0, 8)}`;
    const snap = await seedPage(slug, 'agent_written', 'Agent draft.');
    const fakeRow = {
      id: 999999,
      request_id: randomUUID(),
      source_id: 'default',
      source_incarnation: '00000000-0000-0000-0000-000000000000',
      slug,
      page_id: snap.page.id,
      operation: 'put_page',
      principal_kind: 'local_stdio',
      principal_id: 'curator-agent-example',
      authority: { remote: true, scopes: ['read', 'write'], sourceIds: ['default'], principal: { kind: 'local_stdio', id: 'curator-agent-example' } },
      intent: { slug, content: md('Canon Note', 'Curator raced update.'), expected_revision: snap.revision, refuse_lowering: true },
    } as never;
    // 1. Prepare succeeds while page is still agent_written
    const prepared = await preparePageMutation(engine, fakeRow, { engine: engine.kind } as never);
    expect(prepared.noop).toBe(false);
    // 2. Owner confirms concurrently AFTER prepare (knowledge_revision stays identical!)
    await engine.transaction(async tx => {
      await withTrustPromotion(tx, 'user_confirmed', async () => {
        await tx.executeRaw('UPDATE pages SET trust_tier = $2 WHERE source_id = $1 AND slug = $3', ['default', 'user_confirmed', slug]);
      });
    });
    const afterConfirm = await pageState(slug);
    expect(afterConfirm.revision).toBe(snap.revision);
    expect(afterConfirm.tier).toBe('user_confirmed');
    // 3. In-transaction validate(tx) catches the newly confirmed tier under the page lock!
    await expect(engine.transaction(tx => prepared.validate!(tx))).rejects.toMatchObject({ code: 'trust_lowering_refused' });
    expect(await pageState(slug)).toEqual(afterConfirm);
  });
});
