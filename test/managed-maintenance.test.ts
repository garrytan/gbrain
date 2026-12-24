import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureCorpusSpoolDir, sessionCorpusFileName } from '../src/core/context/corpus-segments.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { runPhasePatterns } from '../src/core/cycle/patterns.ts';
import { maintenancePreflight, publishMaintenancePage, prepareMaintenanceMutation, submitMaintenanceIntent } from '../src/core/persistence/prepared-maintenance.ts';
import { claimWorktree, getWorktreeBinding, acquireWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { claimNextWrite, getWriteRequestById } from '../src/core/persistence/journal.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { localHostId, revokeLocalWriter } from '../src/core/persistence/identity.ts';
import { readJournalLimits } from '../src/core/persistence/limits.ts';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { withSubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { declareDerivation } from '../src/core/trust/taint.ts';
import { testBackends } from './helpers/test-backends.ts';
import { rawProvenanceCheck } from '../src/commands/doctor/checks/core-health.ts';
import { __setMaintenanceWriteWaitForTests } from '../src/core/persistence/maintenance-wait.ts';
import { testWaitMs } from './helpers/wait-for.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-maintenance-db-'));
let closePostgres: (() => Promise<void>) | undefined;
let restoreWriteWait: () => void = () => {};
// Cases that drive a publication into write_pending on purpose wait a short
// budget; every case that must commit keeps the production 5s.
async function pendingWait<T>(run: () => Promise<T>): Promise<T> {
  const restore = __setMaintenanceWriteWaitForTests(testWaitMs(500));
  try { return await run(); } finally { restore(); }
}
beforeAll(async () => {
  restoreWriteWait = __setMaintenanceWriteWaitForTests(5_000);
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: dataDir }); await engine.initSchema(); engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine); closePostgres = pg.close;
  }
}, 120_000);
afterAll(async () => {
  restoreWriteWait();
  for (const engine of engines) { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  await closePostgres?.(); resetGateway(); rmSync(dataDir, { recursive: true, force: true });
});

async function fixture(run: (engine: BrainEngine, sourceId: string, root: string) => Promise<void>, owner = true) {
  for (const engine of engines) {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-maintenance-test-'));
    const root = join(dir, 'brain'); mkdirSync(root);
    const sourceId = `maintenance-${randomUUID().slice(0, 8)}`;
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
        await engine.setConfig('sync.write_through', 'true');
        await engine.setConfig('dream.patterns.enabled', 'false');
        await engine.setConfig('dream.synthesize.enabled', 'false');
        await engine.setConfig('dream.synthesize.session_corpus_dir', root);
        if (owner) await claimWorktree(engine, sourceId, root);
        await run(engine, sourceId, root);
      });
    } finally {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function seed(engine: BrainEngine, sourceId: string, slug = 'people/example', visibility = 'world') {
  const ctx = { engine, sourceId, remote: false as const, config: { engine: engine.kind, embedding_disabled: true },
    dryRun: false, logger: { info() {}, warn() {}, error() {} } };
  await submitPageMutation(ctx, { operation: 'put_page', params: {
    slug, content: `---\ntitle: Example\ntype: note\n---\nExample evidence for ${slug}.`, request_id: randomUUID(),
  } });
  await seedFacts(engine, sourceId, slug, visibility);
}

// #6023: untyped facts that differ in a number token no longer cluster, so
// the seeded claims vary by a plain word instead of a digit.
const WORDS = ['alpha', 'beta', 'gamma'] as const;
async function seedFacts(engine: BrainEngine, sourceId: string, slug: string, visibility = 'world') {
  const vector = `[${[1, ...Array(1535).fill(0)].join(',')}]`;
  for (let i = 0; i < 3; i++) {
    await engine.executeRaw(`INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,confidence,valid_from,embedding,embedding_model,embedded_text_hash)
      VALUES($1,$2,$3,'fact','test',$4,$5,$6::timestamptz,$7::vector,'openai:text-embedding-3-large',md5($3))`,
    [sourceId, slug, `Example claim ${WORDS[i]}`, visibility, 0.9 - i / 10, `2026-01-0${i + 1}T00:00:00Z`, vector]);
  }
}

const REVISED = 'Revised by maintenance';
async function publishExample(engine: BrainEngine, sourceId: string) {
  const authority = (await maintenancePreflight(engine, sourceId))!;
  const before = (await engine.readPageSnapshot('people/example', { sourceId }))!;
  return publishMaintenancePage(engine, authority, 'people/example', `---\ntitle: Example\ntype: note\n---\n${REVISED}`, { expectedRevision: before.revision });
}

test('managed disabled public phases perform no admission or owner work', async () => {
  await fixture(async (engine, sourceId, root) => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    expect((await runPhasePatterns(engine, { brainDir: root, sourceId, dryRun: false })).status).toBe('skipped');
    expect((await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false })).status).toBe('skipped');
    expect(await engine.executeRaw('SELECT id FROM persistence_requests WHERE source_id=$1', [sourceId])).toHaveLength(0);
    expect(await getWorktreeBinding(engine, sourceId)).toBeNull();
  }, false);
});

test('managed enabled synthesis and patterns refuse a missing owner before provider work', async () => {
  await fixture(async (engine, sourceId, root) => {
    await engine.setConfig('dream.synthesize.enabled', 'true');
    await engine.setConfig('dream.patterns.enabled', 'true');
    for (let i = 0; i < 3; i++) await engine.executeRaw(
      "INSERT INTO pages(source_id,slug,type,title,compiled_truth) VALUES($1,$2,'note','Reflection','Example evidence')",
      [sourceId, `wiki/personal/reflections/missing-owner-${i}`]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    let calls = 0;
    __setChatTransportForTests(async () => { calls++; throw new Error('Unexpected fixture provider call'); });
    try {
      for (const phase of [runPhaseSynthesize, runPhasePatterns]) {
        const result = await phase(engine, { brainDir: root, sourceId, dryRun: false });
        expect(result.status).toBe('fail');
        expect(result.error?.message).toContain('canonical owner');
      }
      expect(calls).toBe(0);
    } finally { __setChatTransportForTests(null); }
    expect(await engine.executeRaw('SELECT id FROM minion_jobs WHERE data->>\'source_id\'=$1', [sourceId])).toHaveLength(0);
  }, false);
});

test('maintenance admission honors configured byte quotas', async () => {
  await fixture(async (engine, sourceId) => {
    await seed(engine, sourceId);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const limits = await readJournalLimits(engine);
    expect(limits.principalIntentBytes).toBe(64 * 1024 ** 2);
    expect(limits.brainIntentBytes).toBe(256 * 1024 ** 2);
    const key = 'persistence.limits.principal_intent_bytes';
    const original = await engine.getConfig(key);
    try {
      await engine.setConfig(key, '64');
      await expect(publishExample(engine, sourceId)).rejects.toMatchObject({ code: 'queue_capacity' });
      expect((await engine.readPageSnapshot('people/example', { sourceId }))!.page.compiled_truth).not.toContain(REVISED);
      await engine.setConfig(key, '8192');
      await publishExample(engine, sourceId);
      expect((await engine.readPageSnapshot('people/example', { sourceId }))!.page.compiled_truth).toContain(REVISED);
    } finally {
      if (original === null) await engine.executeRaw('DELETE FROM config WHERE key=$1', [key]);
      else await engine.setConfig(key, original);
    }
  });
}, 30_000);

test('paused owner retains an admitted write and a fresh process publishes without resubmission', async () => {
  await fixture(async (engine, sourceId, root) => {
    await seed(engine, sourceId);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const binding = (await getWorktreeBinding(engine, sourceId))!;
    const lock = (await acquireWorktree(binding, 5000))!;
    expect(lock).not.toBeNull();
    try {
      await expect(pendingWait(() => publishExample(engine, sourceId))).rejects.toThrow();
      await engine.executeRaw("UPDATE persistence_worktrees SET state='draining' WHERE id=$1::uuid", [binding.worktree_id]);
      await disposePersistenceConsumer(engine);
      expect(readFileSync(join(root, 'people/example.md'), 'utf8')).not.toContain(REVISED);
    } finally { await lock.release(); }
    const [row] = await engine.executeRaw<WriteRequest>("SELECT * FROM persistence_requests WHERE source_id=$1 AND intent->>'kind'='managed_maintenance_page'", [sourceId]);
    expect(row).toBeDefined();
    startPersistenceConsumer(engine, { engine: engine.kind, embedding_disabled: true });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect((await getWriteRequestById(engine, row.id))!.state).toBe('queued');
    await disposePersistenceConsumer(engine);
    await engine.executeRaw("UPDATE persistence_worktrees SET state='active' WHERE id=$1::uuid", [binding.worktree_id]);
    let databaseUrl: string | undefined;
    if (engine.kind === 'postgres') {
      const [db] = await engine.executeRaw<{ name: string }>('SELECT current_database() AS name');
      const url = new URL(process.env.DATABASE_URL!); url.pathname = `/${db.name}`; databaseUrl = url.toString();
    }
    const config = { engine: engine.kind, database_path: engine.kind === 'pglite' ? dataDir : undefined,
      database_url: databaseUrl, embedding_disabled: true };
    await engine.disconnect();
    const child = Bun.spawn([process.execPath, 'test/helpers/maintenance-restart.ts'], {
      cwd: process.cwd(), env: { ...process.env, GBRAIN_MAINTENANCE_TEST_CONFIG: JSON.stringify(config),
      GBRAIN_MAINTENANCE_TEST_REQUEST: row.id }, stdout: 'pipe', stderr: 'pipe' });
    const code = await child.exited;
    const stderr = await new Response(child.stderr).text();
    await engine.connect(config);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect((await getWriteRequestById(engine, row.id))!.state).toBe('committed');
    expect(readFileSync(join(root, 'people/example.md'), 'utf8')).toContain(REVISED);
  });
}, 60_000);

test('retained page output conflicts after a concurrent revision and rejects replaced source authority', async () => {
  await fixture(async (engine, sourceId) => {
    await seed(engine, sourceId);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const authority = (await maintenancePreflight(engine, sourceId))!;
    const before = (await engine.readPageSnapshot('people/example', { sourceId }))!;
    await publishMaintenancePage(engine, authority, 'people/example', '---\ntitle: Example\ntype: note\n---\nNew revision', { expectedRevision: before.revision });
    await expect(publishMaintenancePage(engine, authority, 'people/example', 'Stale output', { expectedRevision: before.revision }))
      .rejects.toMatchObject({ code: 'revision_conflict' });
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('DELETE FROM sources WHERE id=$1', [sourceId]);
    await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await expect(publishMaintenancePage(engine, authority, 'notes/replaced', 'Never published', { expectedRevision: null }))
      .rejects.toMatchObject({ code: 'source_changed' });
  });
}, 30_000);

test('remote queued jobs cannot acquire fabricated local maintenance authority', async () => {
  await fixture(async (engine, sourceId) => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await expect(withSubmissionAuthority({ version: 1, kind: 'remote_agent', principal: { kind: 'oauth_client', id: 'example-client' },
      grant: { scopes: ['admin'], sourceId, sourceCreatedAt: new Date().toISOString(), allowedTools: ['put_page'], allowedSlugPrefixes: ['*'] },
      payloadHash: '0'.repeat(64) }, () => maintenancePreflight(engine, sourceId))).rejects.toMatchObject({ code: 'permission_denied' });
  });
});

test('publication intersects the accepted local grant with current revocation', async () => {
  await fixture(async (engine, sourceId) => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const authority = (await maintenancePreflight(engine, sourceId))!;
    await revokeLocalWriter(engine, authority.writer.principal.id);
    await expect(publishMaintenancePage(engine, authority, 'notes/revoked', 'Forbidden output', { expectedRevision: null }))
      .rejects.toMatchObject({ code: 'permission_denied' });
    expect(await engine.readPageSnapshot('notes/revoked', { sourceId })).toBeNull();
  });
});

test('a commit failure leaves the page and its file unchanged', async () => {
  await fixture(async (engine, sourceId, root) => {
    await seed(engine, sourceId);
    const original = readFileSync(join(root, 'people/example.md'), 'utf8');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const lock = (await acquireWorktree((await getWorktreeBinding(engine, sourceId))!, 5000))!;
    expect(lock).not.toBeNull();
    try {
      await expect(pendingWait(() => publishExample(engine, sourceId))).rejects.toThrow();
      await disposePersistenceConsumer(engine);
    } finally { await lock.release(); }
    const row = (await claimNextWrite(engine, localHostId()))!;
    expect(row.source_id).toBe(sourceId);
    const prepared = await prepareMaintenanceMutation(engine, row, { engine: engine.kind, embedding_disabled: true });
    const outcome = await publishMutation(engine, row, prepared, localHostId(), { boundary: async name => {
      if (name === 'before_commit') throw new Error('Injected fixture commit failure');
    } });
    expect(outcome.state).toBe('failed');
    expect((await engine.readPageSnapshot('people/example', { sourceId }))!.page.compiled_truth).not.toContain(REVISED);
    expect(readFileSync(join(root, 'people/example.md'), 'utf8')).toBe(original);
  });
}, 40_000);

test('a consolidate request an earlier version queued ends as skipped: facts, takes and the file stay as they were', async () => {
  await fixture(async (engine, sourceId, root) => {
    await seed(engine, sourceId);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const authority = (await maintenancePreflight(engine, sourceId))!;
    const page = (await engine.readPageSnapshot('people/example', { sourceId }))!;
    const bytes = readFileSync(join(root, 'people/example.md'), 'utf8');
    const facts = () => engine.executeRaw('SELECT id,valid_until,consolidated_at,consolidated_into FROM facts WHERE source_id=$1 ORDER BY id', [sourceId]);
    const before = await facts();
    const label = () => engine.executeRaw('SELECT trust_tier,write_origin FROM pages WHERE id=$1', [page.page.id]);
    const edges = () => engine.executeRaw("SELECT * FROM derivation_inputs WHERE derived_table='pages' AND derived_id=$1", [page.page.id]);
    const labelBefore = await label();
    const factIds = before.map(row => Number((row as { id: number }).id));
    const receipt = await submitMaintenanceIntent(engine, authority, 'people/example', { kind: 'managed_maintenance_consolidate', expected_revision: page.revision,
      facts: [], pages: [], claim: 'Example claim alpha', weight: 0.9, source: 'test', since: '2026-01-01',
      derivation: declareDerivation({ tier: 'unknown', origin: { channel: 'derive:consolidate' } }, factIds.map(id => ({ table: 'facts' as const, id, tier: 'unknown' as const, origin: null }))) }, randomUUID());
    expect(receipt).toMatchObject({ status: 'skipped', reason: 'step_removed' });
    expect(await label()).toEqual(labelBefore);
    expect(await edges()).toEqual([]);
    expect(await facts()).toEqual(before);
    expect(await engine.executeRaw('SELECT id FROM takes WHERE page_id=$1', [page.page.id])).toHaveLength(0);
    expect(readFileSync(join(root, 'people/example.md'), 'utf8')).toBe(bytes);
  });
}, 30_000);

test('a note merge or its delete that an earlier version asks for is refused, and both pages stay as they were', async () => {
  await fixture(async (engine, sourceId, root) => {
    await seed(engine, sourceId, 'alex');
    await seed(engine, sourceId, 'people/alex-example');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const authority = (await maintenancePreflight(engine, sourceId))!;
    const state = async () => ({
      pages: await engine.executeRaw('SELECT slug,compiled_truth,deleted_at FROM pages WHERE source_id=$1 ORDER BY slug', [sourceId]),
      facts: await engine.executeRaw('SELECT id,entity_slug,source_markdown_slug,expired_at FROM facts WHERE source_id=$1 ORDER BY id', [sourceId]),
      files: ['alex.md', 'people/alex-example.md'].map(file => readFileSync(join(root, file), 'utf8')),
    });
    const before = await state();
    const note = (await engine.readPageSnapshot('alex', { sourceId }))!;
    const target = (await engine.readPageSnapshot('people/alex-example', { sourceId }))!;
    const merge = { kind: 'managed_maintenance_phantom_merge', expected_revision: target.revision, content: serializePageToMarkdown(target.page, target.tags),
      phantom_slug: 'alex', phantom_page_id: note.page.id, phantom_revision: note.revision, row_map: [] };
    const remove = { kind: 'managed_maintenance_phantom_delete', expected_revision: note.revision, canonical_slug: 'people/alex-example' };
    for (const [slug, intent] of [['people/alex-example', merge], ['alex', remove]] as const) {
      await expect(submitMaintenanceIntent(engine, authority, slug, intent, randomUUID())).rejects.toMatchObject({
        code: 'revision_conflict', message: 'gbrain no longer moves a short note into another page.' });
      expect(await state()).toEqual(before);
    }
  });
}, 30_000);

test('managed synthesis drives real children and publishes repaired provenance plus summary without repeated model calls', async () => {
  await fixture(async (engine, sourceId, root) => {
    await seed(engine, sourceId);
    const transcript = join(ensureCorpusSpoolDir(root), sessionCorpusFileName('2026-09-20-session', sourceId));
    const quote = 'we charge for durability because reliable memories should survive every tool';
    writeFileSync(transcript, `User: ${quote}.\n${'Assistant: Discuss the long term roadmap.\n'.repeat(15)}`);
    await engine.setConfig('dream.synthesize.enabled', 'true');
    await engine.setConfig('dream.synthesize.cooldown_hours', '0');
    await engine.setConfig('dream.synthesize.min_chars', '100');
    await engine.setConfig('dream.synthesize.link_manifest', 'false');
    await engine.setConfig('dream.synthesize.mode', 'oneshot');
    await engine.setConfig('models.dream.synthesize', 'anthropic:claude-sonnet-4-6');
    await engine.setConfig('models.dream.triage', 'anthropic:claude-sonnet-4-6');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    let calls = 0;
    __setChatTransportForTests(async opts => {
      calls++;
      const user = String(opts.messages?.[0]?.content ?? '');
      const hash = /hash suffix \(USE THIS in slugs\): ([a-z0-9-]+)/i.exec(user)?.[1] ?? 'missing';
      const text = (opts.system ?? '').startsWith('You triage a conversation transcript')
        ? JSON.stringify({ score: 0.9, content_type: 'reflection', segments: [{ quote, note: 'evidence' }], entities: [], reasons: ['durable insight'] })
        : JSON.stringify({ pages: [{ slug: `wiki/personal/reflections/session-${hash}`, title: 'Session', type: 'note',
          body: `A memory strategy with [[people/example]]. Allegedly: "an entirely invented quotation that should lose its marks".` }], skipped: false });
      return { text, blocks: [{ type: 'text', text }], stopReason: 'end',
        usage: { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: opts.model!, providerId: 'anthropic' };
    });
    try {
      await withEnv({ ANTHROPIC_API_KEY: 'sk-test-maintenance' }, async () => {
        const opts = { brainDir: root, sourceId, dryRun: false, inputFile: transcript, date: '2026-09-20' };
        const binding = (await getWorktreeBinding(engine, sourceId))!;
        const completion = await engine.getConfig('dream.synthesize.last_completion_ts');
        const pending = await pendingWait(() => runPhaseSynthesize(engine, { ...opts, yieldDuringPhase: async () => {
          const rows = await engine.executeRaw("SELECT id FROM minion_jobs WHERE status='completed' AND data->>'source_id'=$1 LIMIT 1", [sourceId]);
          if (rows.length) await engine.executeRaw("UPDATE persistence_worktrees SET state='draining' WHERE id=$1::uuid", [binding.worktree_id]);
        } }));
        expect(pending.status).toBe('warn');
        expect(pending.details.publish_pending).toBe(1);
        expect(await engine.getConfig('dream.synthesize.last_completion_ts')).toBe(completion);
        const retainedCalls = calls;
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('DELETE FROM dream_verdicts');
        await engine.executeRaw("UPDATE persistence_worktrees SET state='active' WHERE id=$1::uuid", [binding.worktree_id]);
        const result = await runPhaseSynthesize(engine, opts);
        expect(result.status).toBe('ok');
        expect(calls).toBe(retainedCalls);
        expect(result.details.pages_written).toBe(1);
        const slug = (result.details.written_slugs as string[])[0];
        const page = (await engine.readPageSnapshot(slug, { sourceId }))!;
        expect(page.page.frontmatter.dream_generated).toBe(true);
        expect(page.page.compiled_truth).not.toContain('"an entirely invented');
        expect(parseMarkdown(readFileSync(join(root, `${slug}.md`), 'utf8'))).toEqual(parseMarkdown(serializePageToMarkdown(page.page, page.tags)));
        const summary = String(result.details.summary_slug);
        expect(readFileSync(join(root, `${summary}.md`), 'utf8')).toContain('Dream cycle 2026-09-20');
        const before = calls;
        await disposePersistenceConsumer(engine);
        const replay = await runPhaseSynthesize(engine, opts);
        expect(replay.status).toBe('ok');
        expect(calls).toBe(before);
        await engine.setConfig('dream.synthesize.summary_file_write', 'false');
        const dbOnly = await runPhaseSynthesize(engine, { ...opts, date: '2026-09-21' });
        expect(dbOnly.status).toBe('ok');
        expect(await engine.readPageSnapshot(String(dbOnly.details.summary_slug), { sourceId })).not.toBeNull();
        expect(existsSync(join(root, `${dbOnly.details.summary_slug}.md`))).toBe(false);
        expect(calls).toBe(before);
        await engine.setConfig('dream.synthesize.summary_file_write', 'true');
      });
    } finally { __setChatTransportForTests(null); }
  });
}, 90_000);

for (const managed of [true, false]) test(`#5733: ${managed ? 'managed' : 'unmanaged'} patterns output carries the dream_generated stamp in the database and the file`, async () => {
  await fixture(async (engine, sourceId, root) => {
    for (let i = 0; i < 3; i++) await seed(engine, sourceId, `wiki/personal/reflections/example-${i}`);
    await engine.setConfig('dream.patterns.enabled', 'true');
    await engine.setConfig('models.dream.patterns', 'anthropic:claude-sonnet-4-6');
    await engine.setConfig('agent.use_gateway_loop', 'true');
    if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    let calls = 0;
    __setChatTransportForTests(async opts => {
      calls++;
      const text = calls === 1 ? '' : 'Saved the pattern.';
      return { text, blocks: calls === 1 ? [{ type: 'tool-call', toolCallId: 'pattern-write', toolName: 'brain_put_page', input: {
        slug: 'wiki/personal/patterns/stamped', content: '---\ntitle: Stamped pattern\ntype: note\n---\nA recurring theme in [[wiki/personal/reflections/example-0]].',
      } }] : [{ type: 'text', text }], stopReason: calls === 1 ? 'tool_calls' : 'end',
      usage: { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: opts.model!, providerId: 'anthropic' };
    });
    try {
      await withEnv({ ANTHROPIC_API_KEY: 'sk-test-maintenance' }, async () => {
        const result = await runPhasePatterns(engine, { brainDir: root, sourceId, dryRun: false, once: true, cycleDate: '2026-02-03' });
        expect(result.details.patterns_written).toBe(1);
        const page = (await engine.readPageSnapshot('wiki/personal/patterns/stamped', { sourceId }))!;
        expect(page.page.frontmatter).toMatchObject({ dream_generated: true, dream_cycle_date: '2026-02-03', dream_created_cycle_date: '2026-02-03' });
        expect(parseMarkdown(readFileSync(join(root, 'wiki/personal/patterns/stamped.md'), 'utf8')).frontmatter)
          .toMatchObject({ dream_generated: true, dream_cycle_date: '2026-02-03' });
      });
    } finally { __setChatTransportForTests(null); }
  });
}, 90_000);

for (const managed of [true, false]) test(`#5884: ${managed ? 'managed' : 'unmanaged'} patterns output passes raw_provenance${managed ? ' on every run that rewrites it' : ''}`, async () => {
  await fixture(async (engine, sourceId, root) => {
    for (let i = 0; i < 3; i++) await seed(engine, sourceId, `wiki/personal/reflections/example-${i}`);
    await engine.setConfig('dream.patterns.enabled', 'true');
    await engine.setConfig('models.dream.patterns', 'anthropic:claude-sonnet-4-6');
    await engine.setConfig('agent.use_gateway_loop', 'true');
    if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    let calls = 0;
    __setChatTransportForTests(async opts => {
      calls++;
      const write = calls % 2 === 1;
      return { text: write ? '' : 'Saved the pattern.', blocks: write ? [{ type: 'tool-call', toolCallId: `pattern-write-${calls}`, toolName: 'brain_put_page', input: {
        slug: 'wiki/personal/patterns/traced', content: `---\ntitle: Traced pattern\ntype: note\n---\nA recurring theme, run ${calls}, in [[wiki/personal/reflections/example-0]].`,
      } }] : [{ type: 'text', text: 'Saved the pattern.' }], stopReason: write ? 'tool_calls' : 'end',
      usage: { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: opts.model!, providerId: 'anthropic' };
    });
    try {
      await withEnv({ ANTHROPIC_API_KEY: 'sk-test-maintenance' }, async () => {
        for (const cycleDate of managed ? ['2026-02-03', '2026-02-04'] : ['2026-02-03']) {
          const result = await runPhasePatterns(engine, { brainDir: root, sourceId, dryRun: false, once: true, cycleDate });
          expect(result.details.patterns_written).toBe(1);
          const page = (await engine.readPageSnapshot('wiki/personal/patterns/traced', { sourceId }))!;
          expect(page.page.compiled_truth).toContain(`run ${calls - 1}`);
          expect(page.page.frontmatter).toMatchObject({ dream_generated: true, raw_trace_exempt: true,
            raw_trace_exempt_reason: 'derived from reflections under wiki/personal/reflections/; raw traces live on the cited reflection pages' });
          expect(await rawProvenanceCheck(engine)).toMatchObject({ name: 'raw_provenance', status: 'ok' });
        }
        expect(parseMarkdown(readFileSync(join(root, 'wiki/personal/patterns/traced.md'), 'utf8')).frontmatter)
          .toMatchObject({ raw_trace_exempt: true });
      });
    } finally { __setChatTransportForTests(null); }
  });
}, 90_000);

test('managed patterns scopes evidence and publishes through the real admitted subagent operation', async () => {
  await fixture(async (engine, sourceId, root) => {
    for (let i = 0; i < 3; i++) await seed(engine, sourceId, `wiki/personal/reflections/example-${i}`);
    await engine.executeRaw("INSERT INTO pages(source_id,slug,type,title,compiled_truth) VALUES('default',$1,'note','Foreign','Foreign source evidence')",
      [`wiki/personal/reflections/foreign-${sourceId}`]);
    await engine.executeRaw("INSERT INTO pages(source_id,slug,type,title,compiled_truth,frontmatter) VALUES($1,$2,'note','Private','Private evidence',$3::text::jsonb)",
      [sourceId, 'wiki/personal/reflections/private-example', JSON.stringify({ visibility: 'private' })]);
    await engine.setConfig('dream.patterns.enabled', 'true');
    await engine.setConfig('models.dream.patterns', 'anthropic:claude-sonnet-4-6');
    await engine.setConfig('agent.use_gateway_loop', 'true');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    let calls = 0;
    __setChatTransportForTests(async opts => {
      calls++;
      const text = calls === 1 ? '' : 'Saved the pattern.';
      return { text, blocks: calls === 1 ? [{ type: 'tool-call', toolCallId: 'pattern-write', toolName: 'brain_put_page', input: {
        slug: 'wiki/personal/patterns/example', content: '---\ntitle: Example pattern\ntype: note\n---\nA recurring theme in [[wiki/personal/reflections/example-0]].',
      } }] : [{ type: 'text', text }], stopReason: calls === 1 ? 'tool_calls' : 'end',
      usage: { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: opts.model!, providerId: 'anthropic' };
    });
    try {
      await withEnv({ ANTHROPIC_API_KEY: 'sk-test-maintenance' }, async () => {
        const result = await runPhasePatterns(engine, { brainDir: root, sourceId, dryRun: false, once: true });
        expect(result.status).toBe('ok');
        expect(result.details.reflections_considered).toBe(3);
        expect(result.details.patterns_written).toBe(1);
        const page = (await engine.readPageSnapshot('wiki/personal/patterns/example', { sourceId }))!;
        expect(parseMarkdown(readFileSync(join(root, 'wiki/personal/patterns/example.md'), 'utf8'))).toEqual(parseMarkdown(serializePageToMarkdown(page.page, page.tags)));
        const before = calls;
        const replay = await runPhasePatterns(engine, { brainDir: root, sourceId, dryRun: false, once: true });
        expect(replay.status).toBe('ok');
        expect(calls).toBe(before);
      });
    } finally { __setChatTransportForTests(null); }
  });
}, 90_000);

test('#6236: a held claim-source rewrite of an existing pattern page submits no patterns child (0 model calls)', async () => {
  await fixture(async (engine, sourceId, root) => {
    for (let i = 0; i < 3; i++) await seed(engine, sourceId, `wiki/personal/reflections/example-${i}`);
    const list = Array.from({ length: 50 }, (_, i) => `      - wiki/personal/reflections/old-${i}`).join('\n');
    const ctx = { engine, sourceId, remote: false as const, config: { engine: engine.kind, embedding_disabled: true },
      dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'wiki/personal/patterns/legacy', request_id: randomUUID(),
      content: `---\ntitle: Legacy\ntype: note\ndream_generated: true\nunverified_claims:\n  - text: a claim\n    reason: quote_not_in_source\n    sources:\n${list}\n---\nA legacy pattern.` } });
    await engine.setConfig('dream.patterns.enabled', 'true');
    await engine.setConfig('models.dream.patterns', 'anthropic:claude-sonnet-4-6');
    await engine.setConfig('agent.use_gateway_loop', 'true');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    let calls = 0;
    __setChatTransportForTests(async opts => {
      calls++;
      return { text: 'done', blocks: [{ type: 'text', text: 'done' }], stopReason: 'end',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: opts.model!, providerId: 'anthropic' };
    });
    const lock = (await acquireWorktree((await getWorktreeBinding(engine, sourceId))!, 5000))!;
    expect(lock).not.toBeNull();
    try {
      await withEnv({ ANTHROPIC_API_KEY: 'sk-test-maintenance' }, async () => {
        const result = await pendingWait(() => runPhasePatterns(engine, { brainDir: root, sourceId, dryRun: false, once: true, cycleDate: '2026-02-03' }));
        expect(result.status).toBe('skipped');
        expect(result.details).toMatchObject({ reason: 'pattern_claims_pending', held: ['wiki/personal/patterns/legacy'] });
        expect(calls).toBe(0);
        expect(await engine.executeRaw("SELECT id FROM minion_jobs WHERE name='subagent' AND data->>'source_id'=$1", [sourceId])).toHaveLength(0);
      });
    } finally { await lock.release(); __setChatTransportForTests(null); }
  });
}, 90_000);
