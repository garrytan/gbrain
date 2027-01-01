/**
 * #5969 (D3): a put_page / put_pages body that leaves out the Timeline section.
 * Remote callers are refused unless they pass drop_timeline; a local writer
 * without a revision keeps the rows; an explicitly empty section and a partial
 * edit are ordinary deletes; every write that deletes rows reports
 * `timeline_rows_removed` (dates only). Runs on PGLite and, through test/e2e,
 * Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { operations, operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError, type AuthInfo } from '../src/core/ops/contract.ts';
import { cliRenderContext, deriveNext, renderAction, toAgentError, type Action, type RenderContext, type RenderedAction } from '../src/core/agent-output.ts';
import { dispatchRenderContext, dispatchToolCall } from '../src/mcp/dispatch.ts';
import { allowedOpNames, type McpSurface } from '../src/mcp/surface.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { publicFailureDetail } from '../src/core/persistence/publication-failure.ts';
import { storedTimelineOmissionRefusal, timelineOmissionRefusal } from '../src/core/persistence/timeline-omission.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { MANAGED_WRITER_GUARD_FUNCTION_SQL } from '../src/core/persistence/writer-guard-schema.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { installPre5983Guard } from './helpers/pre-5983-guard.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-timeline-omission-'));
let closePostgres: (() => Promise<void>) | undefined;
const logger = { info() {}, warn() {}, error() {} };

beforeAll(async () => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({}); await engine.initSchema(); engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine); closePostgres = pg.close;
  }
}, 120_000);
afterAll(async () => {
  for (const engine of engines) { await disposePersistenceConsumer(engine); if (engine.kind === 'pglite') await engine.disconnect(); }
  await closePostgres?.(); resetGateway(); rmSync(dataDir, { recursive: true, force: true });
});

const slug = 'projects/example';
const head = '---\ntype: note\ntitle: Example project\n---\n';
const authored = '- **2026-08-01** | markdown — Launch review\n- **2026-08-03** | markdown — Pilot signed';
const withTimeline = (body: string, timeline = authored) => `${head}${body}\n\n## Timeline\n\n${timeline}\n`;
const withoutTimeline = (body: string) => `${head}${body}\n`;

interface Fixture {
  engine: BrainEngine; root: string; sourceId: string; local: OperationContext; remote: OperationContext;
  revision(): Promise<string>; rows(): Promise<string[]>; body(): Promise<string>;
  put(ctx: OperationContext, content: string, extra?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/** A page with two authored bullets plus one add_timeline_entry row: three stored rows, all with bullets in the body. */
async function fixture(run: (f: Fixture) => Promise<void>, opts: { managed?: boolean } = {}) {
  for (const engine of engines) {
    const dir = mkdtempSync(join(dataDir, 'case-'));
    const root = join(dir, 'brain'); mkdirSync(root);
    const sourceId = `omission-${randomUUID().slice(0, 8)}`;
    const local = { engine, sourceId, remote: false, config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, logger } as unknown as OperationContext;
    const remote = { ...local, remote: true } as OperationContext;
    const f: Fixture = {
      engine, root, sourceId, local, remote,
      revision: async () => (await engine.readPageSnapshot(slug, { sourceId }))!.revision,
      rows: async () => (await engine.executeRaw<{ d: string }>(`SELECT t.date::text || ' ' || t.summary AS d FROM timeline_entries t JOIN pages p ON p.id=t.page_id
        WHERE p.source_id=$1 AND p.slug=$2 AND t.event_page_id IS NULL ORDER BY t.date, t.summary`, [sourceId, slug])).map(r => r.d),
      body: async () => { const s = (await engine.readPageSnapshot(slug, { sourceId }))!; return `${s.page.compiled_truth}\n${s.page.timeline ?? ''}`; },
      put: (ctx, content, extra = {}) => submitPageMutation(ctx, { operation: 'put_page', params: { slug, content, request_id: randomUUID(), ...extra } }),
    };
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
        await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, scope, source_id) VALUES ($1, 'x', $1, 'read write', $2)`, [`client-${sourceId}`, sourceId]);
        await claimWorktree(engine, sourceId, root);
        if (opts.managed) {
          await engine.setConfig('sync.write_through', 'true');
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
        await f.put(local, withTimeline('First draft.'));
        await submitPageMutation(local, { operation: 'add_timeline_entry', params: { slug, date: '2026-08-05', summary: 'Customer call', source: 'operator', request_id: randomUUID() } });
        expect(await f.rows()).toEqual(['2026-08-01 Launch review', '2026-08-03 Pilot signed', '2026-08-05 Customer call']);
        await run(f);
      });
    } finally {
      installFaultHook(undefined);
      if (opts.managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await disposePersistenceConsumer(engine);
    }
  }
}

const ALL = ['2026-08-01 Launch review', '2026-08-03 Pilot signed', '2026-08-05 Customer call'];
async function refusal(run: () => Promise<unknown>): Promise<OperationError> {
  try { await run(); } catch (error) { if (error instanceof OperationError) return error; throw error; }
  throw new Error('expected a refusal');
}

function remoteDispatchOpts(sourceId: string, transport: 'stdio' | 'http', surface: McpSurface) {
  const clientId = `client-${sourceId}`;
  const auth: AuthInfo | undefined = transport === 'http'
    ? { token: 't', clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['read', 'write'], sourceId } as AuthInfo
    : undefined;
  return { remote: true as const, transport, surface, allowedOps: allowedOpNames(operations, surface), sourceId, ...(auth ? { auth } : {}) };
}

function assertDestructiveRetryFix(fix: RenderedAction | undefined, expected: { slug: string; sourceId: string; revision?: string; rowsText: string; expectMcp?: boolean }) {
  expect(fix).toBeDefined();
  const then = fix!.then;
  expect(then).toBeDefined();
  expect(then!.next).toBe('ask_user');
  expect(then!.next).not.toBe('run');
  expect(then!.consent).toContain('destructive');
  expect(then!.user_message).toBeDefined();
  expect(then!.user_message).toContain(expected.slug);
  expect(then!.user_message).toContain(expected.rowsText);
  if (expected.expectMcp !== false) {
    const expectedArgs = expected.revision
      ? { slug: expected.slug, source_id: expected.sourceId, expected_revision: expected.revision, drop_timeline: true }
      : { slug: expected.slug, source_id: expected.sourceId, drop_timeline: true };
    expect(then!.mcp).toEqual({ tool: 'put_page', arguments: expectedArgs });
  }
  if (!expected.revision) {
    expect(then!.inputs?.map(i => i.name)).toContain('expected_revision');
  }
}

describe('#5969 (D3) remote put_page that omits the Timeline section', () => {
  for (const [label, extra] of [['with expected_revision', 'revision'], ['with force', 'force']] as const) {
    test(`is refused ${label} and deletes nothing; the fix re-reads the page, then requires ask_user destructive consent for drop_timeline`, async () => {
      await fixture(async f => {
        const currentRev = await f.revision();
        const params = extra === 'revision' ? { expected_revision: currentRev } : { force: true };
        const error = await refusal(() => f.put(f.remote, withoutTimeline('Remote rewrite.'), params));
        expect(error.code).toBe('timeline_rows_would_be_removed');
        expect(error.message).toContain('3 timeline row(s) dated 2026-08-01 to 2026-08-05');
        expect(error.message).not.toContain('Launch review');
        expect(error.fix?.then?.consent).toContain('destructive');
        expect(error.fix?.then?.user_message).toContain(slug);
        expect(error.fix?.then?.user_message).toContain('3 timeline row(s) dated 2026-08-01 to 2026-08-05');
        expect(error.fix?.then?.user_message).not.toContain('Launch review');
        const json = error.toJSON() as { fix?: RenderedAction };
        expect(json.fix?.mcp).toEqual({ tool: 'get_page', arguments: { slug, source_id: f.sourceId, include_content: true } });
        assertDestructiveRetryFix(json.fix, { slug, sourceId: f.sourceId, revision: currentRev, rowsText: '3 timeline row(s) dated 2026-08-01 to 2026-08-05' });
        for (const [transport, surface] of [['stdio', 'full'], ['stdio', 'starter'], ['http', 'full'], ['http', 'starter']] as const) {
          const opts = remoteDispatchOpts(f.sourceId, transport, surface);
          const env = toAgentError(error, { transport, op: 'put_page', mutating: true, idempotent: true, render: dispatchRenderContext(opts) });
          expect(env.fix?.next).toBe('run');
          assertDestructiveRetryFix(env.fix, { slug, sourceId: f.sourceId, revision: currentRev, rowsText: '3 timeline row(s) dated 2026-08-01 to 2026-08-05' });
        }
        // Even with ask_user stripped and preapproved returning true, destructive consent routes to ask_user (agent-output.ts deriveNext).
        const mcpPreapproved: RenderContext = { transport: 'http', isCallable: () => true, preapproved: () => true };
        expect(deriveNext({ ...error.fix!.then!, ask_user: undefined } as Action, mcpPreapproved)).toBe('ask_user');
        expect(await f.rows()).toEqual(ALL);
        expect(await f.body()).toContain('First draft.');
        // A caller cannot declare its own section.
        expect((await refusal(() => f.put(f.remote, withoutTimeline('Remote rewrite.'), { ...params, timeline_section: 'present' }))).code)
          .toBe('timeline_rows_would_be_removed');
        // After explicit user approval, retrying with fix.then.mcp.arguments does not hit revision_required.
        const retryArgs = json.fix!.then!.mcp!.arguments;
        const approved = await f.put(f.remote, withoutTimeline('Approved remote rewrite.'), { ...retryArgs });
        expect(approved.timeline_rows_removed).toMatchObject({ count: 3, earliest: '2026-08-01', latest: '2026-08-05' });
        expect(await f.rows()).toEqual([]);
      });
    }, 120_000);
  }

  test('following the agent operator contract (auto-running every step with next: run) through dispatchToolCall leaves all timeline rows intact for both put_page and put_pages', async () => {
    await fixture(async f => {
      const currentRev = await f.revision();
      const opts = remoteDispatchOpts(f.sourceId, 'http', 'starter');
      const walkAutoRun = async (fix: RenderedAction | undefined) => {
        const ran: string[] = [];
        let stoppedOnAsk = false;
        for (let step: RenderedAction | undefined = fix; step; step = step.then) {
          if (step.next === 'run' && step.mcp) {
            ran.push(step.mcp.tool);
            const r = await dispatchToolCall(f.engine, step.mcp.tool, step.mcp.arguments, opts);
            expect(r.isError).toBeUndefined();
          } else {
            expect(step.next).toBe('ask_user');
            stoppedOnAsk = true;
            break;
          }
        }
        expect(ran).toEqual(['get_page']);
        expect(stoppedOnAsk).toBe(true);
      };

      const putRes = await dispatchToolCall(f.engine, 'put_page',
        { slug, source_id: f.sourceId, content: withoutTimeline('Contract loop rewrite.'), expected_revision: currentRev, request_id: randomUUID() }, opts);
      expect(putRes.isError).toBe(true);
      const putEnv = JSON.parse(putRes.content[0]!.text) as { code: string; fix?: RenderedAction };
      expect(putEnv.code).toBe('timeline_rows_would_be_removed');
      await walkAutoRun(putEnv.fix);
      expect(await f.rows()).toEqual(ALL);

      const batchOpts = remoteDispatchOpts(f.sourceId, 'http', 'full');
      const batchRes = await dispatchToolCall(f.engine, 'put_pages',
        { source_id: f.sourceId, request_id: randomUUID(), pages: [{ slug, content: withoutTimeline('Contract loop batch.'), expected_revision: currentRev }] }, batchOpts);
      expect(batchRes.isError).toBeUndefined();
      const batchBody = JSON.parse(batchRes.content[0]!.text) as { pages: Array<{ state: string; error?: { code: string; fix?: RenderedAction } }> };
      expect(batchBody.pages[0]).toMatchObject({ state: 'refused', error: { code: 'timeline_rows_would_be_removed' } });
      await walkAutoRun(batchBody.pages[0]!.error!.fix);
      expect(await f.rows()).toEqual(ALL);
    });
  }, 120_000);

  test('MCP dispatchToolCall put_page emits fix.then.next ask_user with destructive consent on both starter and full surfaces', async () => {
    await fixture(async f => {
      const currentRev = await f.revision();
      for (const [transport, surface] of [['http', 'starter'], ['http', 'full'], ['stdio', 'starter'], ['stdio', 'full']] as const) {
        const res = await dispatchToolCall(f.engine, 'put_page',
          { slug, source_id: f.sourceId, content: withoutTimeline('Remote rewrite.'), expected_revision: currentRev, request_id: randomUUID() },
          remoteDispatchOpts(f.sourceId, transport, surface));
        expect(res.isError).toBe(true);
        const env = JSON.parse(res.content[0]!.text) as { code: string; fix?: RenderedAction };
        expect(env.code).toBe('timeline_rows_would_be_removed');
        expect(env.fix?.next).toBe('run');
        assertDestructiveRetryFix(env.fix, { slug, sourceId: f.sourceId, revision: currentRev, rowsText: '3 timeline row(s) dated 2026-08-01 to 2026-08-05' });
      }
      expect(await f.rows()).toEqual(ALL);
    });
  }, 120_000);

  test('preserving remote put_page (force / omitted expected_revision) over unmarked + materialized rows reports the full retry deletion scope in consent prompt', async () => {
    await fixture(async f => {
      // Seed 1 unmarked bullet + 2 materialized bullets (materialized via preserving put over DB-only rows).
      await f.put(f.local, withTimeline('Mixed draft.', '- **2025-01-01** | markdown — Initial milestone'), { force: true });
      await f.engine.transaction(tx => withCoordinatedWrite(tx, [f.sourceId], async () => {
        await tx.executeRaw(
          `INSERT INTO timeline_entries(page_id,date,source,summary,detail) SELECT id,'2026-03-01','operator','Materialized one','' FROM pages WHERE source_id=$1 AND slug=$2`,
          [f.sourceId, slug]);
        await tx.executeRaw(
          `INSERT INTO timeline_entries(page_id,date,source,summary,detail) SELECT id,'2026-04-01','operator','Materialized two','' FROM pages WHERE source_id=$1 AND slug=$2`,
          [f.sourceId, slug]);
      }, TEST_WRITE_ATTRIBUTION));
      // A local preserving put (force: true, no expected_revision) materializes both DB-only rows as marked bullets into the page body.
      await f.put(f.local, withTimeline('Mixed draft materialized.', '- **2025-01-01** | markdown — Initial milestone'), { force: true });
      expect(await f.body()).toContain('<!-- gbrain:materialized ');
      expect(await f.rows()).toEqual(['2025-01-01 Initial milestone', '2026-03-01 Materialized one', '2026-04-01 Materialized two']);

      const currentRev = await f.revision();
      // With force: true, refusal reports all 3 rows and pins expected_revision.
      const forcedErr = await refusal(() => f.put(f.remote, withoutTimeline('Remote preserving rewrite.'), { force: true }));
      expect(forcedErr.code).toBe('timeline_rows_would_be_removed');
      expect(forcedErr.message).toContain('3 timeline row(s) dated 2025-01-01 to 2026-04-01');
      expect(forcedErr.message).not.toContain('Materialized one');
      expect(forcedErr.fix?.then?.user_message).toContain('3 timeline row(s) dated 2025-01-01 to 2026-04-01');
      expect(forcedErr.fix?.then?.user_message).not.toContain('Materialized one');
      expect(JSON.parse(forcedErr.detail!)).toEqual({
        count: 3, earliest: '2025-01-01', latest: '2026-04-01', expected_revision: currentRev,
      });
      assertDestructiveRetryFix(forcedErr.toJSON().fix as RenderedAction | undefined, {
        slug, sourceId: f.sourceId, revision: currentRev, rowsText: '3 timeline row(s) dated 2025-01-01 to 2026-04-01',
      });
      // Without expected_revision or force, refusal still reports all 3 rows but does NOT leak or pin expected_revision (preserving revision_required).
      const unconditionedErr = await refusal(() => f.put(f.remote, withoutTimeline('Remote unconditioned rewrite.'), {}));
      expect(unconditionedErr.code).toBe('timeline_rows_would_be_removed');
      expect(unconditionedErr.message).toContain('3 timeline row(s) dated 2025-01-01 to 2026-04-01');
      expect(JSON.parse(unconditionedErr.detail!)).toEqual({
        count: 3, earliest: '2025-01-01', latest: '2026-04-01',
      });
      assertDestructiveRetryFix(unconditionedErr.toJSON().fix as RenderedAction | undefined, {
        slug, sourceId: f.sourceId, rowsText: '3 timeline row(s) dated 2025-01-01 to 2026-04-01',
      });
      // Retrying an unconditioned refusal's fix.then.mcp.arguments without supplying expected_revision still fails revision_required.
      const uncondRetry = await refusal(() => f.put(f.remote, withoutTimeline('Unconditioned retry.'), { ...unconditionedErr.fix!.then!.mcp!.arguments }));
      expect(uncondRetry.code).toBe('revision_required');
      expect(await f.rows()).toEqual(['2025-01-01 Initial milestone', '2026-03-01 Materialized one', '2026-04-01 Materialized two']);
      // After user confirms deleting all 3 rows on the forced refusal, executing fix.then.mcp.arguments deletes the exact same 3 rows reported in user_message.
      const approved = await f.put(f.remote, withoutTimeline('Approved mixed rewrite.'), { ...forcedErr.fix!.then!.mcp!.arguments });
      expect(approved.timeline_rows_removed).toMatchObject({ count: 3, earliest: '2025-01-01', latest: '2026-04-01' });
      expect(await f.rows()).toEqual([]);
    });
  }, 120_000);

  test('drop_timeline: true deletes and reports them (dates only); revert_version restores them', async () => {
    await fixture(async f => {
      const before = await f.revision();
      const receipt = await f.put(f.remote, withoutTimeline('Remote rewrite.'), { expected_revision: before, drop_timeline: true });
      expect(receipt.timeline_rows_removed).toMatchObject({ count: 3, earliest: '2026-08-01', latest: '2026-08-05',
        fix: { mcp: { tool: 'get_versions', arguments: { slug, limit: 5, include_body: false } } } });
      expect(JSON.stringify(receipt.timeline_rows_removed)).not.toContain('Launch review');
      expect(await f.rows()).toEqual([]);
      const versions = await operationsByName.get_versions.handler(f.local, { slug, include_body: false }) as Array<{ id: number }>;
      const prior = versions[0]!;
      await operationsByName.revert_version.handler(f.local, { slug, version_id: prior.id, expected_revision: await f.revision(), request_id: randomUUID() });
      expect(await f.rows()).toEqual(ALL);
    });
  }, 120_000);

  test('an explicitly empty section is a deliberate delete: not refused, reported', async () => {
    await fixture(async f => {
      const receipt = await f.put(f.remote, `${head}Remote rewrite.\n\n## Timeline\n`, { force: true });
      expect(receipt.timeline_rows_removed).toMatchObject({ count: 3, earliest: '2026-08-01', latest: '2026-08-05' });
      expect(await f.rows()).toEqual([]);
    });
  }, 120_000);

  test('a partially edited section is a normal diff, reported; an unchanged section reports nothing', async () => {
    await fixture(async f => {
      const current = (await operationsByName.get_page.handler(f.remote, { slug, include_content: true })) as { content: string };
      const kept = await f.put(f.remote, current.content.replace('First draft.', 'Second draft.'), { expected_revision: await f.revision() });
      expect(kept.timeline_rows_removed).toBeUndefined();
      expect(await f.rows()).toEqual(ALL);
      const partial = await f.put(f.remote, current.content.replace('First draft.', 'Third draft.').replace(/^- \*\*2026-08-03\*\*.*\n/m, ''),
        { expected_revision: await f.revision() });
      expect(partial.timeline_rows_removed).toMatchObject({ count: 1, earliest: '2026-08-03', latest: '2026-08-03' });
      expect(await f.rows()).toEqual(['2026-08-01 Launch review', '2026-08-05 Customer call']);
    });
  }, 120_000);
});

describe('#5969 (D3) local writers', () => {
  test('a local put without a revision (the preserving writer) keeps the rows and renders them back', async () => {
    await fixture(async f => {
      const receipt = await f.put(f.local, withoutTimeline('Local rewrite.'), { force: true });
      expect(receipt.timeline_rows_removed).toBeUndefined();
      expect(await f.rows()).toEqual(ALL);
      const body = await f.body();
      expect(body).toContain('Local rewrite.');
      for (const summary of ['Launch review', 'Pilot signed', 'Customer call']) expect(body).toContain(summary);
    });
  }, 120_000);

  test('a local revision-bound put that omits the section deletes the rows and reports them', async () => {
    await fixture(async f => {
      const receipt = await f.put(f.local, withoutTimeline('Local rewrite.'), { expected_revision: await f.revision() });
      expect(receipt.timeline_rows_removed).toMatchObject({ count: 3, earliest: '2026-08-01', latest: '2026-08-05' });
      expect(await f.rows()).toEqual([]);
    });
  }, 120_000);

  test('a local preserving put with an explicitly empty section deletes the rows', async () => {
    await fixture(async f => {
      const receipt = await f.put(f.local, `${head}Local rewrite.\n\n<!-- timeline -->\n`, { force: true });
      expect(receipt.timeline_rows_removed).toMatchObject({ count: 3 });
      expect(await f.rows()).toEqual([]);
    });
  }, 120_000);
});

describe('#5969 (D3) put_pages entries', () => {
  test('an entry that omits the section is refused with ask_user destructive consent and expected_revision; with drop_timeline it commits and reports', async () => {
    await fixture(async f => {
      const putPages = operationsByName.put_pages;
      const currentRev = await f.revision();
      const refused = await putPages.handler(f.remote, { request_id: randomUUID(), source_id: f.sourceId,
        pages: [{ slug, content: withoutTimeline('Batch rewrite.'), expected_revision: currentRev }, { slug: 'notes/other', content: withoutTimeline('Other page.') }] }) as any;
      expect(refused.pages[0]).toMatchObject({ state: 'refused', error: { error: 'timeline_rows_would_be_removed' } });
      assertDestructiveRetryFix(refused.pages[0].error.fix, { slug, sourceId: f.sourceId, revision: currentRev, rowsText: '3 timeline row(s) dated 2026-08-01 to 2026-08-05', expectMcp: false });
      expect(refused.pages[1]).toMatchObject({ state: 'committed' });
      expect(await f.rows()).toEqual(ALL);
      // Through MCP dispatch (where isCallable is wired), put_pages with expected_revision pins expected_revision in fix.then.mcp.arguments.
      const mcpBatchPinned = await dispatchToolCall(f.engine, 'put_pages',
        { request_id: randomUUID(), source_id: f.sourceId, pages: [{ slug, content: withoutTimeline('Batch rewrite with rev.'), expected_revision: currentRev }] },
        remoteDispatchOpts(f.sourceId, 'http', 'full'));
      expect(mcpBatchPinned.isError).toBeFalsy();
      const mcpPinnedBody = JSON.parse(mcpBatchPinned.content[0]!.text) as { pages: Array<{ state: string; error?: { code: string; fix?: RenderedAction } }> };
      expect(mcpPinnedBody.pages[0]).toMatchObject({ state: 'refused', error: { code: 'timeline_rows_would_be_removed' } });
      expect(mcpPinnedBody.pages[0]!.error!.fix?.next).toBe('run');
      assertDestructiveRetryFix(mcpPinnedBody.pages[0]!.error!.fix, { slug, sourceId: f.sourceId, revision: currentRev, rowsText: '3 timeline row(s) dated 2026-08-01 to 2026-08-05' });
      // A create-mode put_pages item (expected_revision omitted) requires ask_user and omits expected_revision from mcp.arguments so revision_required is never bypassed.
      const mcpBatchUncond = await dispatchToolCall(f.engine, 'put_pages',
        { request_id: randomUUID(), source_id: f.sourceId, pages: [{ slug, content: withoutTimeline('Batch rewrite without rev.') }] },
        remoteDispatchOpts(f.sourceId, 'http', 'full'));
      expect(mcpBatchUncond.isError).toBeFalsy();
      const mcpBody = JSON.parse(mcpBatchUncond.content[0]!.text) as { pages: Array<{ state: string; error?: { code: string; fix?: RenderedAction } }> };
      expect(mcpBody.pages[0]).toMatchObject({ state: 'refused', error: { code: 'timeline_rows_would_be_removed' } });
      expect(mcpBody.pages[0]!.error!.fix?.next).toBe('run');
      assertDestructiveRetryFix(mcpBody.pages[0]!.error!.fix, { slug, sourceId: f.sourceId, rowsText: '3 timeline row(s) dated 2026-08-01 to 2026-08-05' });
      const dropped = await putPages.handler(f.remote, { request_id: randomUUID(), source_id: f.sourceId,
        pages: [{ slug, content: withoutTimeline('Batch rewrite.'), expected_revision: currentRev, drop_timeline: true }] }) as any;
      expect(dropped.pages[0]).toMatchObject({ state: 'committed', timeline_rows_removed: { count: 3, earliest: '2026-08-01', latest: '2026-08-05' } });
      expect(await f.rows()).toEqual([]);
    });
  }, 120_000);
});

describe('#5969 (D3) concurrency and replay', () => {
  test('a row added between admission and preparation is refused at page-prepare with full ask_user destructive consent and pinned revision', async () => {
    await fixture(async f => {
      // Remove existing timeline rows so admission sees 0 rows and admits the remote force put_page.
      await f.put(f.local, `${head}Clean draft.\n\n## Timeline\n`, { force: true });
      expect(await f.rows()).toEqual([]);
      let addedRev = '';
      installFaultHook(async (point, detail) => {
        if (point !== 'consumer:preparing' || detail.operation !== 'put_page') return;
        installFaultHook(undefined);
        // Simulate a concurrent timeline row arriving after admission and before page-prepare reads the snapshot.
        await f.engine.transaction(tx => withCoordinatedWrite(tx, [f.sourceId], async () => {
          await tx.executeRaw(
            `UPDATE pages SET timeline=$1 WHERE source_id=$2 AND slug=$3`,
            ['- **2026-08-09** | markdown — Late arrival', f.sourceId, slug]);
          await tx.executeRaw(
            `INSERT INTO timeline_entries(page_id,date,source,summary,detail) SELECT id,'2026-08-09','markdown','Late arrival','' FROM pages WHERE source_id=$1 AND slug=$2`,
            [f.sourceId, slug]);
        }, TEST_WRITE_ATTRIBUTION));
        const snap = (await f.engine.readPageSnapshot(slug, { sourceId: f.sourceId }))!;
        if (snap.page.source_path) writeFileSync(join(f.root, snap.page.source_path), serializePageToMarkdown(snap.page, snap.tags));
        addedRev = snap.revision;
      });
      const res = await dispatchToolCall(f.engine, 'put_page',
        { slug, source_id: f.sourceId, content: withoutTimeline('Remote force rewrite.'), force: true, request_id: randomUUID() },
        remoteDispatchOpts(f.sourceId, 'http', 'full'));
      expect(res.isError).toBe(true);
      expect(addedRev).not.toBe('');
      const env = JSON.parse(res.content[0]!.text) as { code: string; message: string; fix?: RenderedAction };
      expect(env.code).toBe('timeline_rows_would_be_removed');
      expect(env.message).toContain('1 timeline row(s) dated 2026-08-09');
      expect(env.message).not.toContain('Late arrival');
      expect(env.fix?.next).toBe('run');
      assertDestructiveRetryFix(env.fix, { slug, sourceId: f.sourceId, revision: addedRev, rowsText: '1 timeline row(s) dated 2026-08-09' });
      expect(env.fix!.then!.user_message).not.toContain('Late arrival');
      expect(await f.rows()).toEqual(['2026-08-09 Late arrival']);
      // Public receipt error_detail keeps only bounded public keys (no attempt or user content).
      const storedRows = await f.engine.executeRaw<{ error_detail: Record<string, unknown> | null }>(
        `SELECT error_detail FROM persistence_requests WHERE source_id=$1 AND slug=$2 AND error_code='timeline_rows_would_be_removed' ORDER BY created_at DESC LIMIT 1`,
        [f.sourceId, slug]);
      expect(storedRows[0]?.error_detail).toMatchObject({
        origin: 'timeline_rows_would_be_removed', count: 1, earliest: '2026-08-09', latest: '2026-08-09', expected_revision: addedRev,
      });
      expect(JSON.stringify(storedRows[0]?.error_detail)).not.toContain('Late arrival');
      const pubDetail = publicFailureDetail(storedRows[0]?.error_detail);
      expect(pubDetail).toEqual({ origin: 'timeline_rows_would_be_removed', stage: 'preparation' });
      // Post-approval retry using fix.then.mcp.arguments commits without hitting revision_required.
      const retryArgs = env.fix!.then!.mcp!.arguments;
      const approved = await f.put(f.remote, withoutTimeline('Approved after race.'), { ...retryArgs });
      expect(approved.timeline_rows_removed).toMatchObject({ count: 1, earliest: '2026-08-09', latest: '2026-08-09' });
      expect(await f.rows()).toEqual([]);
    });
  }, 120_000);

  test('put_pages entry whose timeline row arrives between admission and preparation is refused with full ask_user destructive consent', async () => {
    await fixture(async f => {
      await f.put(f.local, withTimeline('Batch draft.', '- **2026-08-11** | markdown — Batch late arrival'), { force: true });
      // Remove the entry, its text and its row, before admission so admission passes, then restore both before page-prepare runs.
      const [{ timeline }] = await f.engine.executeRaw<{ timeline: string }>('SELECT timeline FROM pages WHERE source_id=$1 AND slug=$2', [f.sourceId, slug]);
      const setText = (tx: BrainEngine, text: string) => tx.executeRaw('UPDATE pages SET timeline=$3 WHERE source_id=$1 AND slug=$2', [f.sourceId, slug, text]);
      await f.engine.transaction(tx => withCoordinatedWrite(tx, [f.sourceId], async () => {
        await setText(tx, '');
        await tx.executeRaw(`DELETE FROM timeline_entries WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)`, [f.sourceId, slug]);
      }, TEST_WRITE_ATTRIBUTION));
      const cleanRev = await f.revision();
      let addedRev = '';
      installFaultHook(async (point, detail) => {
        if (point !== 'consumer:preparing' || detail.operation !== 'put_page') return;
        installFaultHook(undefined);
        await f.engine.transaction(tx => withCoordinatedWrite(tx, [f.sourceId], async () => {
          await tx.executeRaw(`SELECT set_config('gbrain.materializing_revision', $1, true)`, [cleanRev]);
          await setText(tx, timeline);
          await tx.executeRaw(`INSERT INTO timeline_entries(page_id,date,source,summary,detail) SELECT id,'2026-08-11','markdown','Batch late arrival','' FROM pages WHERE source_id=$1 AND slug=$2`, [f.sourceId, slug]);
        }, TEST_WRITE_ATTRIBUTION));
        addedRev = (await f.engine.readPageSnapshot(slug, { sourceId: f.sourceId }))!.revision;
      });
      const mcpBatch = await dispatchToolCall(f.engine, 'put_pages',
        { source_id: f.sourceId, request_id: randomUUID(), pages: [{ slug, content: withoutTimeline('Batch race rewrite.'), expected_revision: cleanRev }] },
        remoteDispatchOpts(f.sourceId, 'http', 'full'));
      expect(mcpBatch.isError).toBeUndefined();
      expect(addedRev).not.toBe('');
      const body = JSON.parse(mcpBatch.content[0]!.text) as { pages: Array<{ state: string; error?: { code?: string; fix?: RenderedAction } }> };
      expect(body.pages[0]).toMatchObject({ state: 'failed', error: { code: 'timeline_rows_would_be_removed' } });
      assertDestructiveRetryFix(body.pages[0]?.error?.fix, { slug, sourceId: f.sourceId, revision: addedRev, rowsText: '1 timeline row(s) dated 2026-08-11' });
      expect(body.pages[0]?.error?.fix?.then?.user_message).not.toContain('Batch late arrival');
      expect(await f.rows()).toEqual(['2026-08-11 Batch late arrival']);
    });
  }, 120_000);

  test('a row added between preparation and publication is neither deleted nor counted', async () => {
    await fixture(async f => {
      installFaultHook(async (point, detail) => {
        if (point !== 'consumer:prepared' || detail.operation !== 'put_page') return;
        installFaultHook(undefined);
        await f.engine.transaction(tx => withCoordinatedWrite(tx, [f.sourceId], () => tx.executeRaw(
          `INSERT INTO timeline_entries(page_id,date,source,summary,detail) SELECT id,'2026-08-09','operator','Late addition','' FROM pages WHERE source_id=$1 AND slug=$2`,
          [f.sourceId, slug]), TEST_WRITE_ATTRIBUTION));
      });
      const receipt = await f.put(f.remote, withoutTimeline('Remote rewrite.'), { force: true, drop_timeline: true });
      expect(receipt.timeline_rows_removed).toMatchObject({ count: 3, latest: '2026-08-05' });
      expect(await f.rows()).toEqual(['2026-08-09 Late addition']);
    });
  }, 120_000);

  test('failed-writes replay keeps drop_timeline and the section the first admission read', async () => {
    await fixture(async f => {
      for (const table of ['tags', 'timeline_entries', 'takes']) await f.engine.executeRaw(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS source_id TEXT`);
      await installPre5983Guard(f.engine);
      // A new tag makes the pre-#5983 guard refuse the publication, leaving a failed receipt to replay.
      const tagged = `---\ntype: note\ntitle: Example project\ntags: [launched]\n---\nRemote rewrite.\n`;
      await f.put(f.remote, tagged, { force: true, drop_timeline: true }).catch(() => undefined);
      const [failed] = await f.engine.executeRaw<{ intent: Record<string, unknown> }>(
        `SELECT intent FROM persistence_requests WHERE source_id=$1 AND slug=$2 AND state='failed' AND operation='put_page'`, [f.sourceId, slug]);
      expect(failed.intent).toMatchObject({ timeline_section: 'omitted', drop_timeline: true });
      await f.engine.executeRaw(MANAGED_WRITER_GUARD_FUNCTION_SQL);
      const scope = await resolveRepairScope(f.engine, f.sourceId);
      const preview = await (await repairRunner(f.engine, { apply: false, logger })).run('failed-writes', scope, { explicit: true, sourceFlag: f.sourceId });
      const applied = await (await repairRunner(f.engine, { apply: true, logger })).run('failed-writes', scope,
        { explicit: true, sourceFlag: f.sourceId, expect: preview.apply_command!.split('--expect ')[1] });
      expect(applied.outcomes).toEqual({ replayed: 1 });
      expect(await f.rows()).toEqual([]);
      expect(await f.engine.getTags(slug, { sourceId: f.sourceId })).toEqual(['launched']);
    }, { managed: true });
  }, 120_000);
});

describe('#13006 guard: drop_timeline retries never emit next: run', () => {
  test('timelineOmissionRefusal never renders next: run under any transport, surface, callability, or preapproval combination', () => {
    const rev = randomUUID();
    const withRev = timelineOmissionRefusal(slug, 'default', { count: 2, earliest: '2026-08-01', latest: '2026-08-05' }, { expectedRevision: rev });
    const withoutRev = timelineOmissionRefusal(slug, 'default', { count: 1, earliest: '2026-08-09', latest: '2026-08-09' });
    // When expectedRevision is omitted, retry.inputs tells the caller to supply expected_revision so retry does not hit revision_required.
    expect(withoutRev.fix?.then?.mcp?.arguments).toEqual({ slug, source_id: 'default', drop_timeline: true });
    expect(withoutRev.fix?.then?.inputs?.map(i => i.name)).toContain('expected_revision');
    // When expectedRevision is provided, retry.mcp.arguments pins it directly.
    expect(withRev.fix?.then?.mcp?.arguments).toEqual({ slug, source_id: 'default', expected_revision: rev, drop_timeline: true });

    const contexts: RenderContext[] = [
      cliRenderContext(),
      cliRenderContext({ preapproved: () => true }),
      { transport: 'stdio', isCallable: () => true, preapproved: () => false },
      { transport: 'stdio', isCallable: () => true, preapproved: () => true },
      { transport: 'stdio', isCallable: () => false, preapproved: () => true },
      { transport: 'http', isCallable: () => true, preapproved: () => false },
      { transport: 'http', isCallable: () => true, preapproved: () => true },
      { transport: 'http', isCallable: () => false, preapproved: () => true },
      dispatchRenderContext(remoteDispatchOpts('default', 'http', 'starter')),
      dispatchRenderContext(remoteDispatchOpts('default', 'http', 'full')),
      dispatchRenderContext(remoteDispatchOpts('default', 'stdio', 'starter')),
      dispatchRenderContext(remoteDispatchOpts('default', 'stdio', 'full')),
    ];

    for (const err of [withRev, withoutRev]) {
      const retry = err.fix?.then;
      expect(retry).toBeDefined();
      expect(retry!.consent).toContain('destructive');
      expect(retry!.user_message).toBeTruthy();
      for (const renderCtx of contexts) {
        const rendered = renderAction(err.fix!, renderCtx);
        expect(rendered.then?.next).toBe('ask_user');
        expect(rendered.then?.next).not.toBe('run');
        expect(rendered.then?.consent).toContain('destructive');
        // Also verify consent:['destructive'] alone blocks next:'run' even without ask_user on callable MCP contexts.
        const withoutAskFlag = { ...retry!, ask_user: undefined } as Action;
        if (renderCtx.transport !== 'cli' && renderCtx.isCallable('put_page', retry!.mcp?.arguments)) {
          expect(deriveNext(withoutAskFlag, renderCtx)).toBe('ask_user');
        }
        expect(deriveNext(withoutAskFlag, renderCtx)).not.toBe('run');
      }
    }
  });

  test('storedTimelineOmissionRefusal restores safe ask_user destructive consent even for legacy receipts without error_detail', () => {
    const legacy = storedTimelineOmissionRefusal({ slug, source_id: 'default', error_detail: null });
    expect(legacy).toBeDefined();
    expect(legacy!.fix.then?.consent).toEqual(['destructive']);
    expect(legacy!.fix.then?.ask_user).toBe(true);
    expect(legacy!.fix.then?.mcp?.arguments).toEqual({ slug, source_id: 'default', drop_timeline: true });
    expect(legacy!.fix.then?.inputs?.map(i => i.name)).toContain('expected_revision');
    expect(legacy!.fix.then?.user_message).toContain(slug);
    for (const transport of ['http', 'stdio', 'cli'] as const) {
      const rendered = renderAction(legacy!.fix, { transport, isCallable: () => true, preapproved: () => true });
      expect(rendered.then?.next).toBe('ask_user');
      expect(rendered.then?.next).not.toBe('run');
    }
    // Malformed / non-UUID expected_revision in stored detail is ignored safely, falling back to inputs.
    const badRev = storedTimelineOmissionRefusal({
      slug, source_id: 'default',
      error_detail: { origin: 'timeline_rows_would_be_removed', count: 2, earliest: '2026-08-01', latest: '2026-08-05', expected_revision: 'backfill_pending' },
    });
    expect(badRev!.fix.then?.mcp?.arguments).toEqual({ slug, source_id: 'default', drop_timeline: true });
    expect(badRev!.fix.then?.inputs?.map(i => i.name)).toContain('expected_revision');
    expect(badRev!.fix.then?.user_message).toContain('2 timeline row(s) dated 2026-08-01 to 2026-08-05');
  });
});
