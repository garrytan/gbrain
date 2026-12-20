/**
 * GST-7048 Track B (Repair #3 + Repair #4): Option 2 companion status page,
 * trust_lowering_refused receipt propagation (F1), core/starter MCP surface
 * callability for refuse_lowering at +0 schema bytes (F2), CLI large-file
 * --refuse-lowering wording (F3), readable_by companion privacy (F4),
 * companion discovery/links effect & facts_backstop: false (F5/F6), plus
 * fresh-install (v353) and v0.60.851.0 (v351 -> v353) upgrade proofs.
 *
 * Strictly synthetic fixtures only. Runs on PGLite and real PostgreSQL 16
 * via testBackends() across remote: true and remote: false.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations, operationsByName } from '../src/core/operations.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { allowedOpNames, filterOpsForSurface, type McpSurface } from '../src/mcp/surface.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer, writeResponse } from '../src/core/persistence/service.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { isFactsBackstopEligible } from '../src/core/facts/eligibility.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { LATEST_VERSION, runMigrations } from '../src/core/migrate.ts';
import { readTerminalFailures } from '../src/core/persistence/terminal-failures.ts';
import { publicFailureDetail, readTrustLoweringDetail, trustLoweringFailureDetail } from '../src/core/persistence/publication-failure.ts';
import { companionStatusSlug, trustLoweringRefusalCopy } from '../src/core/trust/page-write.ts';
import { writeFailureDiagnostic } from '../src/core/persistence/verb-errors.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { appendFileIo, LOCAL_FRAME_MAX_BYTES, run as runAppendCli, runPutFile } from '../src/cli/commands/append.ts';
import { PAGE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { CliDispatchContext } from '../src/cli/command-table.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(180_000);

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const trackerMd = (title: string, body: string, extraFm = '') =>
  `---\ntype: note\ntitle: ${title}\n${extraFm}---\n\n# ${title}\n\n${body}\n`;

const companionMd = (trackerSlug: string, rowState: string, updatedAt: string, extraFm = '') =>
  `---\ntype: note\nfacts_backstop: false\n${extraFm}---\n# Tracker Status (Automated)\n\nTracks live automated status for [[${trackerSlug}]]. This automated status table records live build checks and deployment readiness.\n\n| Item | State | Updated (UTC) |\n|---|---|---|\n| build-alpha | ${rowState} | ${updatedAt} |\n`;

function assertNoDowngradeNudge(text: string) {
  expect(text).not.toMatch(/without\s+refuse_lowering/i);
  expect(text).not.toMatch(/drop\s+those\s+flags/i);
  expect(text).not.toMatch(/repeat\s+the\s+call\s+without\s+refuse_lowering/i);
  expect(text).not.toMatch(/ask\s+the\s+user\s+before\s+(?:overwriting|writing)\b/i);
}

function assertFixedF1Envelope(env: Record<string, any>, opts: { slug: string; storedTier: string; writerTier: string; remote: boolean }) {
  expect(env.code ?? env.error).toBe('trust_lowering_refused');
  expect(env.write_error).toBe('trust_lowering_refused');
  expect(typeof env.detail).toBe('string');
  expect(JSON.parse(env.detail)).toEqual({ stored_tier: opts.storedTier, writer_tier: opts.writerTier });
  expect(typeof env.docs).toBe('string');
  expect(env.docs).toContain('docs/guides/memory-trust.md#scoped-status-updates');
  expect(typeof env.why).toBe('string');
  expect(env.why.length).toBeGreaterThan(20);
  expect(typeof env.suggestion).toBe('string');
  assertNoDowngradeNudge(env.suggestion);
  expect(env.suggestion).toContain('add_timeline_entry');
  expect(env.suggestion).toContain('remember');
  expect(env.suggestion).toContain('-status');
  expect(env.fix).toBeDefined();
  expect(env.fix.actor).toBe('agent');
  expect(env.fix.next).toBe('run');
  expect(env.fix.actor).not.toBe('host_admin');
  expect(env.fix.next).not.toBe('tell_user_to_run');
  expect(String(env.fix.why)).not.toMatch(/backlink/i);
  if (opts.remote) {
    expect(env.fix.mcp).toEqual({ tool: 'get_page', arguments: { slug: opts.slug, source_id: 'default' } });
  } else {
    expect(env.fix.argv.slice(0, 5)).toEqual(['gbrain', 'get', '--source', 'default', '--json']);
    expect(env.fix.argv.slice(-2)).toEqual(['--', opts.slug]);
  }
}

async function seedCuratedPage(engine: BrainEngine, slug: string, body: string, extraFm = '', sourceId = 'default') {
  await importFromContent(engine, slug, trackerMd('Tracker Example', body, extraFm), { sourceId, noEmbed: true });
  await engine.transaction(async tx => {
    await withTrustPromotion(tx, 'operator_curated', async () => {
      await tx.executeRaw('UPDATE pages SET trust_tier = $2 WHERE source_id = $1 AND slug = $3', [sourceId, 'operator_curated', slug]);
    });
  });
  return (await engine.readPageSnapshot(slug, { sourceId }))!;
}

async function readTrackerRow(engine: BrainEngine, slug: string, sourceId = 'default') {
  const [row] = await engine.executeRaw<{ id: number; trust_tier: string; compiled_truth: string; knowledge_revision: string }>(
    'SELECT id, trust_tier, compiled_truth, knowledge_revision::text AS knowledge_revision FROM pages WHERE source_id = $1 AND slug = $2',
    [sourceId, slug],
  );
  return {
    id: row!.id,
    tier: row!.trust_tier,
    sha: sha256(row!.compiled_truth),
    revision: row!.knowledge_revision,
  };
}

async function callDispatch(
  engine: BrainEngine,
  home: string,
  op: string,
  params: Record<string, unknown>,
  opts: { remote: boolean; surface?: McpSurface; transport?: 'stdio' | 'http'; auth?: AuthInfo; sourceId?: string; allowedOps?: string[] },
): Promise<{ isError: boolean; body: Record<string, any>; raw: ToolResult }> {
  return withEnv({ GBRAIN_HOME: home }, async () => {
    const sourceId = opts.sourceId ?? 'default';
    if (!opts.remote) {
      const out = await dispatchToolCall(engine, op, params, {
        remote: false,
        config: { engine: engine.kind } as never,
        sourceId,
        logger: { info() {}, warn() {}, error() {} },
      } as never);
      const rawText = out.content[0]?.text ?? '';
      let body: Record<string, any>;
      try { body = JSON.parse(rawText); } catch { body = { text: rawText }; }
      return { isError: out.isError === true, body, raw: out };
    }
    const surface = opts.surface ?? 'full';
    const allowedOps = opts.allowedOps ? new Set(opts.allowedOps) : allowedOpNames(operations, surface);
    if (opts.auth) {
      const out = await dispatchToolCall(engine, op, params, {
        remote: true,
        transport: opts.transport ?? 'http',
        surface,
        allowedOps,
        auth: opts.auth,
        config: { engine: engine.kind } as never,
        sourceId,
        logger: { info() {}, warn() {}, error() {} },
        inboundFrameBytes: 4 * 1024 ** 2,
      } as never);
      const rawText = out.content[0]?.text ?? '';
      let body: Record<string, any>;
      try { body = JSON.parse(rawText); } catch { body = { text: rawText }; }
      return { isError: out.isError === true, body, raw: out };
    }
    const reg = await registerLocalWriter(engine, 'stdio', { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: null } as never);
    const out = await withVerifiedLocalRegistration(engine, reg, () => dispatchToolCall(engine, op, params, {
      remote: true,
      transport: opts.transport ?? 'stdio',
      surface,
      allowedOps,
      config: { engine: engine.kind } as never,
      sourceId,
      logger: { info() {}, warn() {}, error() {} },
      auth: { token: 'fixture', clientId: 'status-bot-example', scopes: ['read', 'write'], sourceId },
      inboundFrameBytes: 4 * 1024 ** 2,
    } as never));
    const rawText = out.content[0]?.text ?? '';
    let body: Record<string, any>;
    try { body = JSON.parse(rawText); } catch { body = { text: rawText }; }
    return { isError: out.isError === true, body, raw: out };
  });
}

async function waitForLinksEffect(engine: BrainEngine, requestId: string, timeoutMs = 15_000): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [req] = await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests WHERE request_id = $1::uuid', [requestId]);
    if (req) {
      const [eff] = await engine.executeRaw<{ state: string; outcome: Record<string, unknown> | null }>(
        "SELECT state, outcome FROM persistence_effects WHERE request_id = $1::uuid AND kind = 'links'",
        [req.id],
      );
      if (eff && ['committed', 'failed', 'cancelled'].includes(eff.state)) return eff;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  return null;
}

describe('Closed-enum trust_lowering_refused helpers, companionStatusSlug, and Unicode slug fixes', () => {
  test('trustLoweringFailureDetail, readTrustLoweringDetail, publicFailureDetail, and writeFailureDiagnostic reject invalid tiers and strip attempt', () => {
    expect(trustLoweringFailureDetail({ code: 'trust_lowering_refused', detail: 'stored_tier=operator_curated, writer_tier=agent_written' })).toEqual({
      origin: 'trust_lowering_refused',
      stored_tier: 'operator_curated',
      writer_tier: 'agent_written',
    });
    expect(trustLoweringFailureDetail({ code: 'trust_lowering_refused', detail: JSON.stringify({ stored_tier: 'user_confirmed', writer_tier: 'external_untrusted' }) })).toEqual({
      origin: 'trust_lowering_refused',
      stored_tier: 'user_confirmed',
      writer_tier: 'external_untrusted',
    });
    expect(trustLoweringFailureDetail({ code: 'trust_lowering_refused', detail: '{malformed' })).toBeUndefined();
    expect(trustLoweringFailureDetail({ code: 'trust_lowering_refused', detail: JSON.stringify({ stored_tier: 'bogus', writer_tier: 'agent_written' }) })).toBeUndefined();
    expect(trustLoweringFailureDetail({ code: 'storage_error', detail: 'stored_tier=operator_curated, writer_tier=agent_written' })).toBeUndefined();

    expect(readTrustLoweringDetail({ origin: 'trust_lowering_refused', stored_tier: 'operator_curated', writer_tier: 'agent_written' })).toEqual({
      stored_tier: 'operator_curated',
      writer_tier: 'agent_written',
    });
    expect(readTrustLoweringDetail({ origin: 'other', stored_tier: 'operator_curated', writer_tier: 'agent_written' })).toBeUndefined();
    expect(readTrustLoweringDetail({ origin: 'trust_lowering_refused', stored_tier: 'bogus', writer_tier: 'agent_written' })).toBeUndefined();
    expect(readTrustLoweringDetail(null)).toBeUndefined();

    expect(publicFailureDetail({
      origin: 'trust_lowering_refused',
      stored_tier: 'bogus',
      writer_tier: 'agent_written',
      attempt: { consumer_version: '0.60.852.0' },
    })).toEqual({
      origin: 'trust_lowering_refused',
      writer_tier: 'agent_written',
    });

    const diag = writeFailureDiagnostic('trust_lowering_refused', null);
    expect(diag.reason).toBe('trust_lowering_refused');
    expect(diag.suggestion).toContain('add_timeline_entry');
    expect(diag.suggestion).toContain('companion');
  });

  test('companionStatusSlug avoids double -status and Unicode slugs retain read-only fix while unsafe/empty slugs omit fix', () => {
    expect(companionStatusSlug('projects/tracker-example')).toBe('projects/tracker-example-status');
    expect(companionStatusSlug('projects/api-status')).toBe('projects/api-status-updates');

    const unicodeCopy = trustLoweringRefusalCopy({
      slug: 'projects/café',
      sourceId: 'default',
      storedTier: 'operator_curated',
      writerTier: 'agent_written',
    });
    expect(unicodeCopy.fix?.mcp).toEqual({ tool: 'get_page', arguments: { slug: 'projects/café', source_id: 'default' } });

    const unsafeCopy = trustLoweringRefusalCopy({
      slug: 'projects/bad slug; rm -rf',
      sourceId: 'default',
      storedTier: 'operator_curated',
      writerTier: 'agent_written',
    });
    expect(unsafeCopy.fix).toBeUndefined();
    assertNoDowngradeNudge(unsafeCopy.suggestion);

    const emptyCopy = trustLoweringRefusalCopy({ slug: '', sourceId: 'default' });
    expect(emptyCopy.fix).toBeUndefined();
    assertNoDowngradeNudge(emptyCopy.suggestion);
  });
});

describe('Case 3 (F3): CLI large-file --refuse-lowering refusal guidance', () => {
  let dir: string;
  const originalRead = appendFileIo.readFileSync;
  const cliCtx = { connectEngine: async () => { throw new Error('should not connect engine'); } } as unknown as CliDispatchContext;

  async function captureStderr(fn: () => Promise<unknown>): Promise<{ code: number; stderr: string }> {
    _resetCliExitVerdictForTests();
    const prior = process.exitCode;
    let stderr = '';
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await withEnv({ GBRAIN_HOME: dir, HOME: dir }, fn);
    } finally {
      process.stderr.write = origWrite;
    }
    const code = currentExitCode();
    _resetCliExitVerdictForTests();
    process.exitCode = prior ?? 0;
    return { code, stderr };
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-repair4-cli-'));
    appendFileIo.readFileSync = (p: string) => originalRead(p);
  });

  afterAll(() => {
    appendFileIo.readFileSync = originalRead;
    _resetCliExitVerdictForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  test('gbrain append --file over part cap with --refuse-lowering never suggests dropping flags', async () => {
    const file = join(dir, 'over-append-cap.md');
    writeFileSync(file, '');
    truncateSync(file, LOCAL_FRAME_MAX_BYTES + 1);
    const res = await captureStderr(() => runAppendCli(['projects/tracker-example', '--file', file, '--refuse-lowering'], cliCtx));
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('--refuse-lowering');
    assertNoDowngradeNudge(res.stderr);
    expect(res.stderr).toContain('gbrain get');
    expect(res.stderr).toContain('companion');
  });

  test('gbrain put --file over PAGE_MAX_BYTES with --refuse-lowering never suggests dropping flags', async () => {
    const file = join(dir, 'over-put-cap.md');
    writeFileSync(file, '');
    truncateSync(file, PAGE_MAX_BYTES + 1);
    const res = await captureStderr(() => runPutFile(
      { name: 'put_page', cliHints: { stdin: 'content' } },
      ['projects/tracker-example', '--file', file, '--refuse-lowering'],
      {
        parse: () => ({ slug: 'projects/tracker-example', refuse_lowering: true }),
        connect: async () => { throw new Error('should not connect'); },
        format: () => '',
      },
    ));
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('--refuse-lowering');
    assertNoDowngradeNudge(res.stderr);
    expect(res.stderr).toContain('gbrain get');
    expect(res.stderr).toContain('companion');
  });
});

for (const backend of testBackends()) {
  describe(`[${backend}] GST-7048 Repair #4: Fresh-Install (v353) & Option 2 Proofs (Cases 1, 2, 4, 5, 6)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let home: string;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-repair4-${backend}-`));
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pg = new PGLiteEngine();
        await pg.connect({ engine: 'pglite' } as never);
        await pg.initSchema();
        engine = pg;
        close = () => pg.disconnect();
      }
      await engine.executeRaw("INSERT INTO config (key, value) VALUES ('write_gate.agent_mode', 'off') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await close?.();
      resetGateway();
      rmSync(home, { recursive: true, force: true });
    }, 120_000);

    beforeEach(() => {
      resetGateway();
      __resetPrivateVisibilityCacheForTests();
    });

    test('Case 1 (F1): wire-level trust_lowering_refused envelope across put_page, edit_page, append_page, put_pages on remote & local + non-JSON CLI stderr', async () => {
      for (const remote of [true, false]) {
        const slug = `projects/tracker-f1-${remote ? 'remote' : 'local'}-${randomUUID().slice(0, 8)}`;
        const snap = await seedCuratedPage(engine, slug, 'Owner-curated roadmap line.\n\nSee [[${slug}-status]].'.replace('${slug}', slug));
        const before = await readTrackerRow(engine, slug);

        // 1a. put_page
        const putReqId = randomUUID();
        const putRes = await callDispatch(engine, home, 'put_page', {
          slug, content: trackerMd('Tracker Example', 'Bot overwrite attempt.'),
          expected_revision: snap.revision, request_id: putReqId, refuse_lowering: true,
        }, { remote });
        expect(putRes.isError).toBe(true);
        assertFixedF1Envelope(putRes.body, { slug, storedTier: 'operator_curated', writerTier: 'agent_written', remote });
        expect(await readTrackerRow(engine, slug)).toEqual(before);

        // Verify persistence_requests.error_detail stores closed TrustLoweringRefusalDetail (no user content)
        const [reqRow] = await engine.executeRaw<{ error_code: string; error_detail: Record<string, unknown> | null }>(
          'SELECT error_code, error_detail FROM persistence_requests WHERE request_id = $1::uuid', [putReqId],
        );
        expect(reqRow?.error_code).toBe('trust_lowering_refused');
        expect(reqRow?.error_detail).toMatchObject({
          origin: 'trust_lowering_refused',
          stored_tier: 'operator_curated',
          writer_tier: 'agent_written',
        });

        // Verify operator instrumentation (`sources writer failures <source> --code trust_lowering_refused --state all --since 14d`)
        const failures = await readTerminalFailures(engine, {
          sourceId: 'default',
          code: 'trust_lowering_refused',
          state: 'all',
          sinceDays: 14,
        });
        expect(failures.status).toBe('ok');
        if (failures.status === 'ok') {
          expect(failures.rows?.some(r => r.request_id === putReqId && r.code === 'trust_lowering_refused' && r.category === 'caller_refusal')).toBe(true);
        }

        // Verify get_write_request receipt read preserves trust_lowering_refused diagnosis & guidance
        const wrRes = await callDispatch(engine, home, 'get_write_request', { request_id: putReqId }, { remote, surface: 'full' });
        expect(wrRes.isError).toBe(false);
        expect(wrRes.body.state).toBe('failed');
        expect(wrRes.body.write_error).toBe('trust_lowering_refused');
        expect(wrRes.body.write_error_reason).toBe('trust_lowering_refused');
        expect(wrRes.body.diagnosis?.category).toBe('caller_refusal');
        expect(wrRes.body.diagnosis?.code).toBe('trust_lowering_refused');
        assertNoDowngradeNudge(wrRes.body.suggestion ?? '');
        if (!remote) {
          expect(wrRes.body.error_detail).toMatchObject({
            origin: 'trust_lowering_refused',
            stored_tier: 'operator_curated',
            writer_tier: 'agent_written',
          });
        }

        // Verify non-JSON CLI stderr shows Fix + Why + Docs without downgrade nudge
        const [fullRow] = await engine.executeRaw<Record<string, unknown>>(
          'SELECT * FROM persistence_requests WHERE request_id = $1::uuid', [putReqId],
        );
        let caught: unknown;
        try { writeResponse(fullRow as never); } catch (e) { caught = e; }
        const cliRendered = renderCliError(caught, { json: false, command: 'put', tty: false });
        expect(cliRendered.stderr).toContain('Error [trust_lowering_refused]:');
        expect(cliRendered.stderr).toContain(`Fix: gbrain get --source default --json -- ${slug}`);
        expect(cliRendered.stderr).toContain('Why:');
        expect(cliRendered.stderr).toContain('Docs:');
        assertNoDowngradeNudge(cliRendered.stderr ?? '');

        // 1b. edit_page
        const editRes = await callDispatch(engine, home, 'edit_page', {
          slug, expected_revision: snap.revision, request_id: randomUUID(), refuse_lowering: true,
          edits: [{ old_text: 'Owner-curated roadmap line.', new_text: 'Bot replaced line.' }],
        }, { remote });
        expect(editRes.isError).toBe(true);
        assertFixedF1Envelope(editRes.body, { slug, storedTier: 'operator_curated', writerTier: 'agent_written', remote });
        expect(await readTrackerRow(engine, slug)).toEqual(before);

        // 1c. append_page
        const appRes = await callDispatch(engine, home, 'append_page', {
          slug, text: 'Bot appended status row.', expected_revision: snap.revision, request_id: randomUUID(), refuse_lowering: true,
        }, { remote });
        expect(appRes.isError).toBe(true);
        assertFixedF1Envelope(appRes.body, { slug, storedTier: 'operator_curated', writerTier: 'agent_written', remote });
        expect(await readTrackerRow(engine, slug)).toEqual(before);

        // 1d. put_pages batch item serialization retains full fix, why, detail, docs, write_error
        const batchRes = await callDispatch(engine, home, 'put_pages', {
          request_id: randomUUID(),
          pages: [{ slug, content: trackerMd('Tracker Example', 'Batch overwrite.'), expected_revision: snap.revision, refuse_lowering: true }],
        }, { remote });
        expect(batchRes.isError).toBe(false);
        expect(batchRes.body.pages[0]?.state).toBe('failed');
        assertFixedF1Envelope(batchRes.body.pages[0].error, { slug, storedTier: 'operator_curated', writerTier: 'agent_written', remote });
        expect(await readTrackerRow(engine, slug)).toEqual(before);
      }
    });

    test('Case 2 (F2): default MCP surfaces (core & starter) accept refuse_lowering: true on put_page and edit_page at +0 schema bytes', async () => {
      // Schema budget proof: refuse_lowering stays omitted from core and starter tools/list schemas
      for (const surface of ['core', 'starter'] as const) {
        const filtered = filterOpsForSurface(operations, surface);
        const defs = buildToolDefs(filtered);
        const putDef = defs.find(d => d.name === 'put_page')!;
        const editDef = defs.find(d => d.name === 'edit_page')!;
        expect(putDef.inputSchema.properties).not.toHaveProperty('refuse_lowering');
        expect(editDef.inputSchema.properties).not.toHaveProperty('refuse_lowering');
      }
      const fullDefs = buildToolDefs(filterOpsForSurface(operations, 'full'));
      expect(fullDefs.find(d => d.name === 'put_page')!.inputSchema.properties).toHaveProperty('refuse_lowering');
      expect(fullDefs.find(d => d.name === 'edit_page')!.inputSchema.properties).toHaveProperty('refuse_lowering');

      // Runtime callability proof across core, starter, and full
      for (const surface of ['core', 'starter', 'full'] as const) {
        const slug = `projects/tracker-f2-${surface}-${randomUUID().slice(0, 8)}`;
        const snap = await seedCuratedPage(engine, slug, 'Owner line for surface check.');
        const before = await readTrackerRow(engine, slug);

        const putRes = await callDispatch(engine, home, 'put_page', {
          slug, content: trackerMd('Tracker Example', 'Attempted rewrite on ' + surface),
          expected_revision: snap.revision, request_id: randomUUID(), refuse_lowering: true,
        }, { remote: true, surface });
        expect(putRes.isError).toBe(true);
        expect(putRes.body.code).not.toBe('param_not_on_surface');
        assertFixedF1Envelope(putRes.body, { slug, storedTier: 'operator_curated', writerTier: 'agent_written', remote: true });

        const editRes = await callDispatch(engine, home, 'edit_page', {
          slug, expected_revision: snap.revision, request_id: randomUUID(), refuse_lowering: true,
          edits: [{ old_text: 'Owner line for surface check.', new_text: 'Bot edit.' }],
        }, { remote: true, surface });
        expect(editRes.isError).toBe(true);
        expect(editRes.body.code).not.toBe('param_not_on_surface');
        assertFixedF1Envelope(editRes.body, { slug, storedTier: 'operator_curated', writerTier: 'agent_written', remote: true });

        expect(await readTrackerRow(engine, slug)).toEqual(before);
      }
    });

    test('Case 4 (F4): private curated tracker + readable_by-scoped companion over remote MCP blocks unauthorized reader and permits authorized bot', async () => {
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      await addMember(engine, 'alice-example');
      await addMember(engine, 'bot-example');
      await addMember(engine, 'bob-example');

      const registerBound = async (label: string, member: string) => {
        const c = await provider.registerClientManual(`repair4-${label}-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], 'default');
        await bindCredential(engine, { kind: 'client', id: c.clientId }, { member });
        const tok = await provider.exchangeClientCredentials(c.clientId, c.clientSecret ?? '');
        return await provider.verifyAccessToken(tok.access_token) as unknown as AuthInfo;
      };
      const botAuth = await registerBound('bot', 'bot-example');
      const bobAuth = await registerBound('bob', 'bob-example');

      const trackerSlug = `projects/private-tracker-example-${randomUUID().slice(0, 8)}`;
      const statusSlug = `${trackerSlug}-status`;
      const trackerSnap = await seedCuratedPage(
        engine,
        trackerSlug,
        `Private owner roadmap. See [[${statusSlug}]].`,
        'readable_by:\n  - alice-example\n  - bot-example\n',
      );
      const beforeTracker = await readTrackerRow(engine, trackerSlug);

      // Bot creates readable_by-scoped companion over remote MCP (starter surface + refuse_lowering: true)
      const createRes = await callDispatch(engine, home, 'put_page', {
        slug: statusSlug,
        content: companionMd(trackerSlug, 'green', '2026-12-16T17:00Z', 'readable_by:\n  - alice-example\n  - bot-example\n'),
        request_id: randomUUID(),
        refuse_lowering: true,
      }, { remote: true, transport: 'http', surface: 'starter', auth: botAuth });
      expect(createRes.isError).toBe(false);

      // Unauthorized remote reader (bob-example) cannot read the companion page
      const bobRead = await callDispatch(engine, home, 'get_page', {
        slug: statusSlug, include_content: true,
      }, { remote: true, transport: 'http', surface: 'starter', auth: bobAuth });
      expect(bobRead.isError).toBe(true);
      expect(JSON.stringify(bobRead.body)).not.toContain('build-alpha');

      // Unauthorized remote writer (bob-example) is denied before trust_lowering_refused (no existence or stored_tier disclosure)
      const bobPut = await callDispatch(engine, home, 'put_page', {
        slug: trackerSlug,
        content: trackerMd('Private Tracker', 'Unauthorized probe.'),
        request_id: randomUUID(),
        refuse_lowering: true,
      }, { remote: true, transport: 'http', surface: 'starter', auth: bobAuth });
      expect(bobPut.isError).toBe(true);
      expect(['permission_denied', 'page_not_found']).toContain(bobPut.body.code);
      expect(bobPut.body.code).not.toBe('trust_lowering_refused');
      expect(JSON.stringify(bobPut.body)).not.toContain('operator_curated');

      // HTTP write-only client (get_page uncallable) on put_pages drops mcp and sets actor='host_admin'
      const woClient = await provider.registerClientManual(`repair4-wo-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'write', [], 'default');
      await bindCredential(engine, { kind: 'client', id: woClient.clientId }, { member: 'bot-example' });
      const woTok = await provider.exchangeClientCredentials(woClient.clientId, woClient.clientSecret ?? '');
      const woAuth = await provider.verifyAccessToken(woTok.access_token) as unknown as AuthInfo;
      const woBatch = await callDispatch(engine, home, 'put_pages', {
        request_id: randomUUID(),
        pages: [{ slug: trackerSlug, content: trackerMd('Private Tracker', 'Write-only batch.'), expected_revision: trackerSnap.revision, refuse_lowering: true }],
      }, { remote: true, transport: 'http', surface: 'full', auth: woAuth, allowedOps: ['put_pages'] });
      expect(woBatch.isError).toBe(false);
      const woItemErr = woBatch.body.pages[0]?.error;
      expect(woItemErr?.code).toBe('trust_lowering_refused');
      expect(woItemErr?.fix?.mcp).toBeUndefined();
      expect(woItemErr?.fix?.actor).toBe('host_admin');

      // Local label-widening-only lower-tier write with refuse_lowering: true refuses with 0 lower_page proposals
      const beforeProps = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM trust_proposals WHERE target_table = 'pages' AND target_id = $1 AND action = 'lower_page'", [beforeTracker.id]);
      const widenRes = await callDispatch(engine, home, 'put_page', {
        slug: trackerSlug,
        content: trackerMd('Tracker Example', `Private owner roadmap. See [[${statusSlug}]].`),
        expected_revision: trackerSnap.revision,
        request_id: randomUUID(),
        refuse_lowering: true,
      }, { remote: false, surface: 'full' });
      expect(widenRes.isError).toBe(true);
      expect(widenRes.body.code).toBe('trust_lowering_refused');
      const afterProps = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM trust_proposals WHERE target_table = 'pages' AND target_id = $1 AND action = 'lower_page'", [beforeTracker.id]);
      expect(afterProps[0]?.n).toBe(beforeProps[0]?.n);

      // Authorized bot updates companion cleanly
      const botRead = await callDispatch(engine, home, 'get_page', {
        slug: statusSlug, include_content: true,
      }, { remote: true, transport: 'http', surface: 'starter', auth: botAuth });
      expect(botRead.isError).toBe(false);
      const rev = botRead.body.revision as string;
      expect(typeof rev).toBe('string');

      const updateRes = await callDispatch(engine, home, 'put_page', {
        slug: statusSlug,
        content: companionMd(trackerSlug, 'yellow', '2026-12-16T17:05Z', 'readable_by:\n  - alice-example\n  - bot-example\n'),
        expected_revision: rev,
        request_id: randomUUID(),
        refuse_lowering: true,
      }, { remote: true, transport: 'http', surface: 'starter', auth: botAuth });
      expect(updateRes.isError).toBe(false);

      // Curated tracker remains 100% owner-authored and byte-identical
      expect(await readTrackerRow(engine, trackerSlug)).toEqual(beforeTracker);
    });

    test('Case 5 (F5/F6): companion facts_backstop: false opts out of paid LLM extraction, async links effect populates backlinks, and repeated ticks keep tracker byte-identical', async () => {
      for (const remote of [true, false]) {
        const trackerSlug = `projects/tracker-example-${remote ? 'rem' : 'loc'}-${randomUUID().slice(0, 8)}`;
        const statusSlug = `${trackerSlug}-status`;
        await seedCuratedPage(engine, trackerSlug, `Owner roadmap for acme-example. Live status: [[${statusSlug}]].`);
        const beforeTracker = await readTrackerRow(engine, trackerSlug);

        // Verify facts_backstop: false eligibility check
        const tick1Content = companionMd(trackerSlug, 'green', '2026-12-16T17:00Z');
        const parsed1 = parseMarkdown(tick1Content, statusSlug);
        expect(isFactsBackstopEligible(statusSlug, parsed1)).toEqual({ ok: false, reason: 'opted_out' });

        // Tick 1: create companion with refuse_lowering: true
        const req1 = randomUUID();
        const r1 = await callDispatch(engine, home, 'put_page', {
          slug: statusSlug, content: tick1Content, request_id: req1, refuse_lowering: true,
        }, { remote, surface: 'starter' });
        expect(r1.isError).toBe(false);

        if (remote) {
          const eff = await waitForLinksEffect(engine, req1);
          expect(eff?.state).toBe('committed');
        }

        // get_backlinks discovers companion from tracker
        const bl = await callDispatch(engine, home, 'get_backlinks', { slug: trackerSlug }, { remote, surface: 'starter' });
        expect(bl.isError).toBe(false);
        expect(JSON.stringify(bl.body)).toContain(statusSlug);

        // Tick 2: update companion with refuse_lowering: true
        const snap = (await engine.readPageSnapshot(statusSlug, { sourceId: 'default' }))!;
        const tick2Content = companionMd(trackerSlug, 'amber', '2026-12-16T17:10Z');
        expect(isFactsBackstopEligible(statusSlug, parseMarkdown(tick2Content, statusSlug))).toEqual({ ok: false, reason: 'opted_out' });
        const r2 = await callDispatch(engine, home, 'put_page', {
          slug: statusSlug, content: tick2Content, expected_revision: snap.revision, request_id: randomUUID(), refuse_lowering: true,
        }, { remote, surface: 'starter' });
        expect(r2.isError).toBe(false);

        // Curated tracker stays byte-identical and operator_curated
        expect(await readTrackerRow(engine, trackerSlug)).toEqual(beforeTracker);
      }
    });

    test('Case 6: fresh-install (v353) ENG-1 add_timeline_entry/remember preserve operator_curated & SQL trigger blocks unauthorized trust raises', async () => {
      const versionStr = await engine.getConfig('version');
      expect(Number(versionStr)).toBe(LATEST_VERSION);
      expect(LATEST_VERSION).toBeGreaterThanOrEqual(353);

      const slug = `projects/tracker-eng1-${randomUUID().slice(0, 8)}`;
      await seedCuratedPage(engine, slug, 'Owner curated summary for acme-example.');

      // ENG-1 add_timeline_entry preserves operator_curated on remote & local
      for (const remote of [true, false]) {
        const tl = await callDispatch(engine, home, 'add_timeline_entry', {
          slug, date: '2026-12-16', source: 'status-bot', summary: `Milestone check (${remote ? 'remote' : 'local'})`,
        }, { remote, surface: 'starter' });
        expect(tl.isError).toBe(false);
        expect((await readTrackerRow(engine, slug)).tier).toBe('operator_curated');

        // ENG-1 remember preserves operator_curated on remote & local
        const rem = await callDispatch(engine, home, 'remember', {
          fact: `acme-example tracker check (${remote ? 'remote' : 'local'}) passed`,
          entity: slug,
          provenance: 'synthetic test',
        }, { remote, surface: 'starter' });
        expect(rem.isError).toBe(false);
        expect((await readTrackerRow(engine, slug)).tier).toBe('operator_curated');
      }

      // Direct SQL trigger check: gbrain_stamp_trust_tier() refuses unauthorized trust raise
      const agentSlug = `projects/companion-raise-check-${randomUUID().slice(0, 8)}`;
      const cr = await callDispatch(engine, home, 'put_page', {
        slug: agentSlug, content: companionMd(slug, 'green', '2026-12-16T17:15Z'), request_id: randomUUID(), refuse_lowering: true,
      }, { remote: true, surface: 'starter' });
      expect(cr.isError).toBe(false);
      expect((await readTrackerRow(engine, agentSlug)).tier).toBe('agent_written');

      let raiseErr: unknown;
      try {
        await engine.executeRaw(
          "UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = 'default' AND slug = $1",
          [agentSlug],
        );
      } catch (err) {
        raiseErr = err;
      }
      expect(raiseErr).toBeDefined();
      expect(String((raiseErr as { message?: string })?.message ?? raiseErr)).toContain('trust_raise_refused');
      expect((await readTrackerRow(engine, agentSlug)).tier).toBe('agent_written');
    });
  });

  describe(`[${backend}] Case 7: v0.60.851.0 (v351) -> Current (v353) Upgrade Proof`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let home: string;

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-repair4-upgrade-${backend}-`));
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pg = new PGLiteEngine();
        await pg.connect({ engine: 'pglite' } as never);
        await pg.initSchema();
        engine = pg;
        close = () => pg.disconnect();
      }
      await engine.executeRaw("INSERT INTO config (key, value) VALUES ('write_gate.agent_mode', 'off') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await close?.();
      resetGateway();
      rmSync(home, { recursive: true, force: true });
    }, 120_000);

    test('upgrade replay from v351 to v353 preserves curated tracker without rewrites and enforces F1/F2/F4/F6 + zero bypasses', async () => {
      // 1. Rewind schema to exact v0.60.851.0 baseline (v351): drop v352 & v353 indexes and set version=351
      await engine.executeRaw('DROP INDEX IF EXISTS pages_source_lower_path_idx');
      await engine.executeRaw('DROP INDEX IF EXISTS idx_facts_fts');
      await engine.setConfig('version', '351');
      expect(await engine.getConfig('version')).toBe('351');

      // 2. Seed synthetic operator_curated tracker + agent_written companion + private tracker while at v351
      const trackerSlug = 'projects/tracker-example';
      const statusSlug = 'projects/tracker-example-status';
      const snapTracker = await seedCuratedPage(engine, trackerSlug, 'Owner roadmap seeded at v0.60.851.0. Status: [[projects/tracker-example-status]].');
      const beforeTracker = await readTrackerRow(engine, trackerSlug);

      await importFromContent(engine, statusSlug, companionMd(trackerSlug, 'green', '2026-12-16T16:00Z'), { sourceId: 'default', noEmbed: true });
      await engine.transaction(async tx => {
        await withTrustPromotion(tx, 'agent_written', async () => {
          await tx.executeRaw("UPDATE pages SET trust_tier = 'agent_written' WHERE source_id = 'default' AND slug = $1", [statusSlug]);
        });
      });
      expect((await readTrackerRow(engine, statusSlug)).tier).toBe('agent_written');

      // Also seed a legacy pre-upgrade refusal receipt row (error_detail IS NULL, as v0.60.851.0 stored it)
      const legacyReqId = randomUUID();
      const legacyRow = {
        id: randomUUID(), request_id: legacyReqId, operation: 'put_page', source_id: 'default', slug: trackerSlug,
        principal_kind: 'local_stdio', principal_id: 'legacy-bot-example', state: 'failed',
        error_code: 'trust_lowering_refused',
        error_message: `Refused put_page on ${trackerSlug}: refuse_lowering is set and this write (agent_written) would lower the page's trust tier from operator_curated. Nothing was written.`,
        error_detail: null, outcome: null, created_at: new Date(), updated_at: new Date(),
      };

      // 3. Run real upgrade migrations from v351 to LATEST_VERSION
      expect(LATEST_VERSION).toBeGreaterThanOrEqual(353);
      const mig = await runMigrations(engine);
      expect(mig.applied).toBe(LATEST_VERSION - 351);
      expect(mig.current).toBe(LATEST_VERSION);
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));

      // (a) Existing curated tracker preserves operator_curated and exact bytes with zero silent rewrites
      expect(await readTrackerRow(engine, trackerSlug)).toEqual(beforeTracker);

      // Legacy pre-upgrade refusal row (error_detail = NULL) still reconstructs non-downgrading guidance + read-only fix
      let legacyErr: any;
      try { writeResponse(legacyRow as never); } catch (e) { legacyErr = e; }
      expect(legacyErr?.code).toBe('trust_lowering_refused');
      expect(legacyErr?.writeError).toBe('trust_lowering_refused');
      assertNoDowngradeNudge(legacyErr?.suggestion ?? '');
      expect(legacyErr?.fix?.mcp).toEqual({ tool: 'get_page', arguments: { slug: trackerSlug, source_id: 'default' } });

      // (b) Post-upgrade bot writes with refuse_lowering: true return fixed F1 wire envelope on local & remote
      for (const remote of [true, false]) {
        const res = await callDispatch(engine, home, 'put_page', {
          slug: trackerSlug, content: trackerMd('Tracker Example', 'Post-upgrade bot rewrite.'),
          expected_revision: snapTracker.revision, request_id: randomUUID(), refuse_lowering: true,
        }, { remote, surface: 'starter' });
        expect(res.isError).toBe(true);
        assertFixedF1Envelope(res.body, { slug: trackerSlug, storedTier: 'operator_curated', writerTier: 'agent_written', remote });
        expect(await readTrackerRow(engine, trackerSlug)).toEqual(beforeTracker);
      }

      // (c) Post-upgrade core & starter refuse_lowering (F2), readable_by companion privacy (F4), and facts_backstop: false (F6)
      for (const surface of ['core', 'starter'] as const) {
        const res = await callDispatch(engine, home, 'edit_page', {
          slug: trackerSlug, expected_revision: snapTracker.revision, request_id: randomUUID(), refuse_lowering: true,
          edits: [{ old_text: 'Owner roadmap seeded at v0.60.851.0.', new_text: 'Bot edit.' }],
        }, { remote: true, surface });
        expect(res.isError).toBe(true);
        expect(res.body.code).not.toBe('param_not_on_surface');
        assertFixedF1Envelope(res.body, { slug: trackerSlug, storedTier: 'operator_curated', writerTier: 'agent_written', remote: true });
      }

      // Post-upgrade readable_by companion privacy
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      await addMember(engine, 'alice-example');
      await addMember(engine, 'bot-example');
      await addMember(engine, 'bob-example');
      const mint = async (label: string, member: string) => {
        const c = await provider.registerClientManual(`upg-${label}-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], 'default');
        await bindCredential(engine, { kind: 'client', id: c.clientId }, { member });
        const tok = await provider.exchangeClientCredentials(c.clientId, c.clientSecret ?? '');
        return await provider.verifyAccessToken(tok.access_token) as unknown as AuthInfo;
      };
      const botAuth = await mint('bot', 'bot-example');
      const bobAuth = await mint('bob', 'bob-example');
      const privStatus = 'projects/private-upgrade-example-status';
      const privCreate = await callDispatch(engine, home, 'put_page', {
        slug: privStatus,
        content: companionMd(trackerSlug, 'green', '2026-12-16T17:20Z', 'readable_by:\n  - alice-example\n  - bot-example\n'),
        request_id: randomUUID(), refuse_lowering: true,
      }, { remote: true, transport: 'http', surface: 'starter', auth: botAuth });
      expect(privCreate.isError).toBe(false);
      expect(isFactsBackstopEligible(privStatus, parseMarkdown(companionMd(trackerSlug, 'green', '2026-12-16T17:20Z'), privStatus))).toEqual({ ok: false, reason: 'opted_out' });
      const bobRead = await callDispatch(engine, home, 'get_page', { slug: privStatus, include_content: true }, { remote: true, transport: 'http', surface: 'starter', auth: bobAuth });
      expect(bobRead.isError).toBe(true);

      // (d) Zero trust-lowering bypass exists post-upgrade
      let raiseErr: unknown;
      try {
        await engine.executeRaw("UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = 'default' AND slug = $1", [statusSlug]);
      } catch (err) {
        raiseErr = err;
      }
      expect(raiseErr).toBeDefined();
      expect(String((raiseErr as { message?: string })?.message ?? raiseErr)).toContain('trust_raise_refused');
      expect(await readTrackerRow(engine, trackerSlug)).toEqual(beforeTracker);
    });
  });
}
