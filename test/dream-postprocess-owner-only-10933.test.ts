/**
 * #10933: managed dream synthesis postprocessing on owner-only folder rules.
 *
 * Proves on both PGLite and PostgreSQL:
 *  1. An anonymous local dream child writing under an owner-only folder rule completes
 *     postprocessing cleanly and recovers pre-existing wedged outputs without manual DB surgery.
 *  2. Owner-only outputs authorized via the local dream-child path are excluded from shared
 *     unlabeled dream-cycle-summaries/<date> (omitting both slug and count, and never
 *     overwriting an existing same-day summary with 0 pages).
 *  3. Mixed runs (public + owner-only) finalize both pages while listing only the public page
 *     and count in dream-cycle-summaries/<date>.
 *  4. submit_job-scoped local_cli maintenance writers work cleanly on both public and
 *     owner-only pages without throwing permission_denied.
 *  5. Negative security proofs: live mcp.stdio_member, stamped stdioMember, delegated/remote
 *     non-owner callers, and revoked stdio writers fail closed.
 *  6. Unrestricted/public dream outputs continue updating dream-cycle-summaries/<date> unchanged.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __testing as synthTesting, runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { summaryProvenanceLines } from '../src/core/cycle/dream-provenance.ts';
import { withLocalScope } from '../src/core/engine-scope.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { STDIO_MEMBER_KEY } from '../src/core/access/caller.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import { OWNER_MEMBER_KEY } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { interruptAfterChild, managedSynthesisFixture, outputSlug, type SynthesisFixture } from './helpers/managed-synthesis-fixture.ts';

const OWNER = 'owner-example';
const BOB = 'bob-example';
const backends = testBackends();
const engines: BrainEngine[] = [];
let dataDir: string;
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gbrain-dream-10933-db-'));
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: dataDir });
    await engine.initSchema();
    engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  for (const engine of engines) { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  await closePostgres?.();
  resetGateway();
  rmSync(dataDir, { recursive: true, force: true });
});

const fixture = (run: (f: SynthesisFixture) => Promise<void>, outputCount = 1) => managedSynthesisFixture(engines, run, outputCount);

async function installOwnerOnlyReflectionsRule(engine: BrainEngine, sourceId: string): Promise<() => Promise<void>> {
  const prevOwner = await engine.getConfig(OWNER_MEMBER_KEY);
  await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [OWNER]);
  await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [BOB]);
  await engine.setConfig(OWNER_MEMBER_KEY, OWNER);
  await proposeRevision(engine, sourceId, [
    { id: 'owner-reflections', prefix: 'wiki/personal/reflections/', readable_by: [`member:${OWNER}`] },
  ], { origin: 'cli', approved: true });
  return async () => {
    await engine.executeRaw("DELETE FROM access_rules WHERE source_id = $1 AND rule_id = 'owner-reflections'", [sourceId]);
    if (prevOwner === null) await engine.unsetConfig(OWNER_MEMBER_KEY);
    else await engine.setConfig(OWNER_MEMBER_KEY, prevOwner);
  };
}

test('#10933: owner-only folder rule completes postprocessing, recovers pre-existing wedged outputs, and never leaks into shared dream summary', async () => {
  await fixture(async ({ engine, sourceId, root, opts, calls }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      // Simulate a pre-existing wedged child output (child committed put_page before postprocessing ran).
      await interruptAfterChild(engine, sourceId, opts);
      const slug = await outputSlug(engine, sourceId);
      const [pageRule] = await engine.executeRaw<{ folder_rule_ids: string[] | null }>(
        'SELECT folder_rule_ids FROM pages WHERE source_id = $1 AND slug = $2',
        [sourceId, slug],
      );
      expect(pageRule?.folder_rule_ids).toEqual([`${sourceId}:owner-reflections`]);

      const spent = calls();
      const recovered = await runPhaseSynthesize(engine, opts);
      expect({ status: recovered.status, error: recovered.error }).toEqual({ status: 'ok', error: undefined });
      expect(calls()).toBe(spent);
      expect(recovered.details.pages_written).toBe(1);
      expect(recovered.details.written_slugs).toEqual([slug]);

      const snapshot = (await engine.readPageSnapshot(slug, { sourceId }))!;
      expect(snapshot.page.frontmatter.dream_generated).toBe(true);
      expect(snapshot.page.compiled_truth).not.toContain('"an entirely invented');
      expect(readFileSync(join(root, `${slug}.md`), 'utf8')).toContain('dream_generated: true');
      expect(await engine.getConfig('dream.synthesize.last_completion_ts')).not.toBeNull();

      // Summary leak guard: no shared unlabeled dream-cycle-summaries/<date> page is created for owner-only outputs.
      const summarySlug = String(recovered.details.summary_slug);
      expect(await engine.readPageSnapshot(summarySlug, { sourceId })).toBeNull();
      expect(existsSync(join(root, `${summarySlug}.md`))).toBe(false);

      // Same-day replay (prior.state === 'committed'): stays ok and STILL does not leak into summary.
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('DELETE FROM dream_verdicts');
      const replay = await runPhaseSynthesize(engine, opts);
      expect({ status: replay.status, error: replay.error }).toEqual({ status: 'ok', error: undefined });
      expect(replay.details.pages_written).toBe(0);
      expect(calls()).toBe(spent);
      expect(await engine.readPageSnapshot(summarySlug, { sourceId })).toBeNull();
    } finally {
      await cleanupRule();
    }
  });
}, 120_000);

test('#10933: owner-only synthesis never overwrites an existing same-day dream summary with 0 pages', async () => {
  await fixture(async ({ engine, sourceId, root, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      const summarySlug = `dream-cycle-summaries/${opts.date}`;
      const existingSummaryBody = [
        `# Dream cycle ${opts.date}`,
        '',
        '**Children:** 1 completed, 0 failed/timeout.',
        '**Pages written:** 1.',
        '',
        '## Pages',
        '',
        '- [[wiki/originals/ideas/earlier-public-note]]',
      ].join('\n');
      await submitPageMutation({
        engine, sourceId, remote: false as const, config: { engine: engine.kind, embedding_disabled: true },
        dryRun: false, logger: { info() {}, warn() {}, error() {} },
      } as never, {
        operation: 'put_page',
        params: {
          slug: summarySlug,
          content: [
            '---',
            `title: Dream cycle ${opts.date}`,
            'type: note',
            'dream_generated: true',
            `dream_cycle_date: ${opts.date}`,
            `dream_created_cycle_date: ${opts.date}`,
            `created: ${opts.date}`,
            '---',
            existingSummaryBody,
          ].join('\n'),
          request_id: randomUUID(),
        },
      });
      const before = (await engine.readPageSnapshot(summarySlug, { sourceId }))!;

      const report = await runPhaseSynthesize(engine, opts);
      expect({ status: report.status, error: report.error }).toEqual({ status: 'ok', error: undefined });
      expect(report.details.pages_written).toBe(1);

      const after = (await engine.readPageSnapshot(summarySlug, { sourceId }))!;
      expect(after.revision).toBe(before.revision);
      expect(after.page.compiled_truth).toContain('**Pages written:** 1.');
      expect(after.page.compiled_truth).toContain('[[wiki/originals/ideas/earlier-public-note]]');
      expect(after.page.compiled_truth).not.toContain('wiki/personal/reflections/');
      expect(after.page.compiled_truth).not.toContain('**Pages written:** 0.');
      expect(existsSync(join(root, `${await outputSlug(engine, sourceId)}.md`))).toBe(true);
    } finally {
      await cleanupRule();
    }
  });
}, 120_000);

test('#10933: mixed public + owner-only run finalizes both pages while summary lists only the public slug and count', async () => {
  await fixture(async ({ engine, sourceId, root, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      const quote = 'we charge for durability because reliable memories should survive every tool';
      __setChatTransportForTests(async chatOpts => {
        const hash = /hash suffix \(USE THIS in slugs\): ([a-z0-9-]+)/i.exec(String(chatOpts.messages?.[0]?.content ?? ''))?.[1] ?? 'missing';
        const text = (chatOpts.system ?? '').startsWith('You triage a conversation transcript')
          ? JSON.stringify({ score: 0.9, content_type: 'reflection', segments: [{ quote, note: 'evidence' }], entities: [], reasons: ['durable insight'] })
          : JSON.stringify({
            pages: [
              {
                slug: `wiki/personal/reflections/session-${hash}`,
                title: 'Owner Reflection',
                type: 'note',
                body: 'Owner reflection with [[people/example]]. Allegedly: "an entirely invented quotation".',
              },
              {
                slug: `wiki/originals/ideas/public-${hash}`,
                title: 'Public Idea',
                type: 'note',
                body: 'Public insight with [[people/example]].',
              },
            ],
            skipped: false,
          });
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end',
          usage: { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model: chatOpts.model!, providerId: 'anthropic' };
      });

      const report = await runPhaseSynthesize(engine, opts);
      expect({ status: report.status, error: report.error }).toEqual({ status: 'ok', error: undefined });
      expect(report.details.pages_written).toBe(2);

      const ownerSlug = await outputSlug(engine, sourceId);
      const [publicRow] = await engine.executeRaw<{ slug: string }>(
        "SELECT slug FROM pages WHERE source_id = $1 AND slug LIKE 'wiki/originals/ideas/public-%'",
        [sourceId],
      );
      const publicSlug = publicRow!.slug;
      expect((await engine.readPageSnapshot(ownerSlug, { sourceId }))!.page.frontmatter.dream_generated).toBe(true);
      expect((await engine.readPageSnapshot(publicSlug, { sourceId }))!.page.frontmatter.dream_generated).toBe(true);

      const summarySlug = String(report.details.summary_slug);
      const summary = (await engine.readPageSnapshot(summarySlug, { sourceId }))!;
      expect(summary.page.compiled_truth).toContain('**Pages written:** 1.');
      expect(summary.page.compiled_truth).toContain(`- [[${publicSlug}]]`);
      expect(summary.page.compiled_truth).not.toContain(ownerSlug);
      expect(readFileSync(join(root, `${summarySlug}.md`), 'utf8')).not.toContain(ownerSlug);
    } finally {
      await cleanupRule();
    }
  });
}, 120_000);

test('#10933: submit_job-scoped local_cli maintenance writer succeeds on both public and owner-only pages', async () => {
  for (const ownerOnly of [false, true]) {
    await fixture(async ({ engine, sourceId, opts }) => {
      const cleanupRule = ownerOnly ? await installOwnerOnlyReflectionsRule(engine, sourceId) : null;
      try {
        await registerLocalWriter(engine, 'cli', {
          sourceIds: ['*'],
          scopes: ['read', 'write'],
          operations: ['submit_job'],
          slugPrefixes: null,
        }, true);
        const report = await runPhaseSynthesize(engine, opts);
        expect({ ownerOnly, status: report.status, error: report.error }).toEqual({ ownerOnly, status: 'ok', error: undefined });
        expect(report.details.pages_written).toBe(1);
        const slug = await outputSlug(engine, sourceId);
        expect((await engine.readPageSnapshot(slug, { sourceId }))!.page.frontmatter.dream_generated).toBe(true);
        const summarySlug = String(report.details.summary_slug);
        if (ownerOnly) {
          expect(await engine.readPageSnapshot(summarySlug, { sourceId })).toBeNull();
        } else {
          const summary = (await engine.readPageSnapshot(summarySlug, { sourceId }))!;
          expect(summary.page.compiled_truth).toContain('**Pages written:** 1.');
          expect(summary.page.compiled_truth).toContain(`- [[${slug}]]`);
        }
      } finally {
        await cleanupRule?.();
      }
    });
  }
}, 120_000);

test('#10933 security: live mcp.stdio_member and stamped stdioMember fail closed on owner-only pages', async () => {
  // 1. Live config mcp.stdio_member bound to a non-owner member (bob-example)
  await fixture(async ({ engine, sourceId, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    const prevStdio = await engine.getConfig(STDIO_MEMBER_KEY);
    try {
      await interruptAfterChild(engine, sourceId, opts);
      const slug = await outputSlug(engine, sourceId);
      await engine.setConfig(STDIO_MEMBER_KEY, BOB);

      const refused = await runPhaseSynthesize(engine, opts);
      expect(refused.status).toBe('fail');
      expect(refused.error?.code).toBe('SYNTH_PHASE_FAIL');
      expect(refused.details.error_code).toBe('page_not_found');
      expect((await engine.readPageSnapshot(slug, { sourceId }))!.page.frontmatter.dream_generated).toBeUndefined();
    } finally {
      if (prevStdio === null) await engine.unsetConfig(STDIO_MEMBER_KEY);
      else await engine.setConfig(STDIO_MEMBER_KEY, prevStdio);
      await cleanupRule();
    }
  });

  // 1b. Live config mcp.stdio_member bound to an unknown or malformed member still fails closed
  for (const rawBinding of ['unknown-disabled-example', 'bob example!']) {
    await fixture(async ({ engine, sourceId, opts }) => {
      const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
      const prevStdio = await engine.getConfig(STDIO_MEMBER_KEY);
      try {
        await interruptAfterChild(engine, sourceId, opts);
        const slug = await outputSlug(engine, sourceId);
        await engine.setConfig(STDIO_MEMBER_KEY, rawBinding);

        const refused = await runPhaseSynthesize(engine, opts);
        expect(refused.status, rawBinding).toBe('fail');
        expect(refused.error?.code, rawBinding).toBe('SYNTH_PHASE_FAIL');
        expect(refused.details.error_code, rawBinding).toBe('page_not_found');
        expect((await engine.readPageSnapshot(slug, { sourceId }))!.page.frontmatter.dream_generated, rawBinding).toBeUndefined();
      } finally {
        if (prevStdio === null) await engine.unsetConfig(STDIO_MEMBER_KEY);
        else await engine.setConfig(STDIO_MEMBER_KEY, prevStdio);
        await cleanupRule();
      }
    });
  }

  // 2. Stamped authority.stdioMember on the stored child request
  await fixture(async ({ engine, sourceId, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      await interruptAfterChild(engine, sourceId, opts);
      const slug = await outputSlug(engine, sourceId);
      await engine.executeRaw(
        `UPDATE persistence_requests SET authority = jsonb_set(authority, '{stdioMember}', to_jsonb($3::text))
         WHERE source_id = $1 AND slug = $2 AND operation = 'put_page' AND state = 'committed'`,
        [sourceId, slug, BOB],
      );

      const refused = await runPhaseSynthesize(engine, opts);
      expect(refused.status).toBe('fail');
      expect(refused.error?.code).toBe('SYNTH_PHASE_FAIL');
      expect(refused.details.error_code).toBe('page_not_found');
      expect((await engine.readPageSnapshot(slug, { sourceId }))!.page.frontmatter.dream_generated).toBeUndefined();
    } finally {
      await cleanupRule();
    }
  });
}, 120_000);

test('#10933 security: delegated/remote non-owner callers and revoked stdio writers fail closed on owner-only pages', async () => {
  // 1. Remote OAuth client non-owner caller
  await fixture(async ({ engine, sourceId, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      await interruptAfterChild(engine, sourceId, opts);
      const slug = await outputSlug(engine, sourceId);
      const clientId = `oauth-nonowner-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw(
        `INSERT INTO oauth_clients (client_id, client_name, scope, source_id, bound_source_id, federated_read, bound_max_concurrent, member_id, delegated_namespace, delegated_slug_prefixes, bound_tools)
         VALUES ($1, $1, 'read write agent', $2, $2, ARRAY[$2], 2, $3, 'prefixes', ARRAY['wiki/personal/reflections/*'], ARRAY['brain_put_page'])`,
        [clientId, sourceId, BOB],
      );
      await engine.executeRaw(
        `UPDATE persistence_requests
            SET principal_kind = 'oauth_client',
                principal_id = $3,
                authority = jsonb_set(
                  jsonb_set(
                    jsonb_set(authority, '{principal}', jsonb_build_object('kind', 'oauth_client', 'id', $3::text)),
                    '{delegated}', 'true'::jsonb
                  ),
                  '{scopes}', '["read","write","agent"]'::jsonb
                )
          WHERE source_id = $1 AND slug = $2 AND operation = 'put_page' AND state = 'committed'`,
        [sourceId, slug, clientId],
      );

      const refused = await runPhaseSynthesize(engine, opts);
      expect(refused.status).toBe('fail');
      expect(refused.error?.code).toBe('SYNTH_PHASE_FAIL');
      expect(refused.details.error_code).toBe('page_not_found');
      expect((await engine.readPageSnapshot(slug, { sourceId }))!.page.frontmatter.dream_generated).toBeUndefined();
    } finally {
      await cleanupRule();
    }
  });

  // 1b. local_stdio request carrying actingFor audience fails closed
  await fixture(async ({ engine, sourceId, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      await interruptAfterChild(engine, sourceId, opts);
      const slug = await outputSlug(engine, sourceId);
      await engine.executeRaw(
        `UPDATE persistence_requests SET authority = jsonb_set(authority, '{actingFor}', '["member:bob-example"]'::jsonb)
         WHERE source_id = $1 AND slug = $2 AND operation = 'put_page' AND state = 'committed'`,
        [sourceId, slug],
      );

      const refused = await runPhaseSynthesize(engine, opts);
      expect(refused.status).toBe('fail');
      expect(refused.error?.code).toBe('SYNTH_PHASE_FAIL');
      expect(refused.details.error_code).toBe('page_not_found');
      expect((await engine.readPageSnapshot(slug, { sourceId }))!.page.frontmatter.dream_generated).toBeUndefined();
    } finally {
      await cleanupRule();
    }
  });

  // 2. Revoked local_stdio writer on owner-only page still warns once with permission_denied (#8110)
  await fixture(async ({ engine, sourceId, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      await interruptAfterChild(engine, sourceId, opts);
      const slug = await outputSlug(engine, sourceId);
      await registerLocalWriter(engine, 'stdio', undefined, true);

      const warned = await runPhaseSynthesize(engine, opts);
      expect({ status: warned.status, error: warned.error }).toEqual({ status: 'warn', error: undefined });
      expect(warned.details.postprocess_conflicts).toEqual([expect.objectContaining({ slug, code: 'permission_denied' })]);
      expect((await engine.readPageSnapshot(slug, { sourceId }))!.page.frontmatter.dream_generated).toBeUndefined();
    } finally {
      await cleanupRule();
    }
  });
}, 120_000);

test('#10933: GBRA-60 child-verified owner-only output completes without postprocess publish and never leaks into shared summary', async () => {
  await managedSynthesisFixture(engines, async ({ engine, sourceId, root, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      const report = await runPhaseSynthesize(engine, opts);
      expect({ status: report.status, error: report.error }).toEqual({ status: 'ok', error: undefined });
      expect(report.details.pages_written).toBe(1);
      const slug = await outputSlug(engine, sourceId);
      const page = (await engine.readPageSnapshot(slug, { sourceId }))!.page;
      expect(page.frontmatter.dream_generated).toBe(true);
      expect(page.compiled_truth).not.toContain('"an entirely invented');
      const [{ n: postprocessed }] = await engine.executeRaw<{ n: number }>(
        "SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = $1 AND slug = $2 AND intent->>'kind' = 'managed_maintenance_page'",
        [sourceId, slug],
      );
      expect(postprocessed).toBe(0);
      const summarySlug = String(report.details.summary_slug);
      expect(await engine.readPageSnapshot(summarySlug, { sourceId })).toBeNull();
      expect(existsSync(join(root, `${summarySlug}.md`))).toBe(false);
    } finally {
      await cleanupRule();
    }
  }, 1, undefined, true);
}, 120_000);

test('#10933 regression: unrestricted public dream outputs continue updating dream-cycle-summaries/<date> unchanged', async () => {
  await fixture(async ({ engine, sourceId, root, opts }) => {
    const report = await runPhaseSynthesize(engine, opts);
    expect({ status: report.status, error: report.error }).toEqual({ status: 'ok', error: undefined });
    expect(report.details.pages_written).toBe(1);
    const slug = await outputSlug(engine, sourceId);
    const summarySlug = String(report.details.summary_slug);
    const summary = (await engine.readPageSnapshot(summarySlug, { sourceId }))!;
    expect(summary.page.compiled_truth).toContain('**Pages written:** 1.');
    expect(summary.page.compiled_truth).toContain(`- [[${slug}]]`);
    expect(readFileSync(join(root, `${summarySlug}.md`), 'utf8')).toContain(`- [[${slug}]]`);
  });
}, 120_000);

test('#10933 regression: public dream summary still writes under withLocalScope when a sibling owner_only (imessage) source exists', async () => {
  await fixture(async ({ engine, sourceId, root, opts }) => {
    const siblingId = `imessage-sibling-${randomUUID().slice(0, 8)}`;
    await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.topology_change', 'on', true)");
      await tx.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"kind":"imessage"}'::jsonb) ON CONFLICT (id) DO NOTHING`,
        [siblingId],
      );
    });
    try {
      const report = await withLocalScope(() => runPhaseSynthesize(engine, opts));
      expect({ status: report.status, error: report.error }).toEqual({ status: 'ok', error: undefined });
      expect(report.details.pages_written).toBe(1);
      const slug = await outputSlug(engine, sourceId);
      const summarySlug = String(report.details.summary_slug);
      const summary = (await engine.readPageSnapshot(summarySlug, { sourceId }))!;
      expect(summary).not.toBeNull();
      expect(summary.page.compiled_truth).toContain('**Pages written:** 1.');
      expect(summary.page.compiled_truth).toContain(`- [[${slug}]]`);
      expect(readFileSync(join(root, `${summarySlug}.md`), 'utf8')).toContain(`- [[${slug}]]`);
    } finally {
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.topology_change', 'on', true)");
        await tx.executeRaw('DELETE FROM sources WHERE id = $1', [siblingId]);
      });
    }
  });
}, 120_000);

test('#10933 security: plain non-subagent local_stdio put_page without restrictedNamespace/autoLinkTrusted fails closed', async () => {
  await fixture(async ({ engine, sourceId, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      await interruptAfterChild(engine, sourceId, opts);
      const slug = await outputSlug(engine, sourceId);
      await engine.executeRaw(
        `UPDATE persistence_requests
            SET authority = jsonb_set(jsonb_set(authority, '{restrictedNamespace}', 'false'::jsonb), '{autoLinkTrusted}', 'false'::jsonb)
          WHERE source_id = $1 AND slug = $2 AND operation = 'put_page' AND state = 'committed'`,
        [sourceId, slug],
      );
      const refused = await runPhaseSynthesize(engine, opts);
      expect(refused.status).toBe('fail');
      expect(refused.error?.code).toBe('SYNTH_PHASE_FAIL');
      expect(refused.details.error_code).toBe('page_not_found');
    } finally {
      await cleanupRule();
    }
  });
}, 120_000);

test('#10933 security: purged owner-only dream output reattached via committed prior fails closed and never leaks into summary', async () => {
  await fixture(async ({ engine, sourceId, root, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      const first = await runPhaseSynthesize(engine, opts);
      expect({ status: first.status, error: first.error }).toEqual({ status: 'ok', error: undefined });
      const slug = await outputSlug(engine, sourceId);
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.write_sources', $1, true)", [JSON.stringify([sourceId])]);
        await tx.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
      });
      await engine.executeRaw("DELETE FROM config WHERE key = 'dream.synthesize.last_completion_ts'");
      const rerun = await runPhaseSynthesize(engine, opts);
      expect({ status: rerun.status, error: rerun.error }).toEqual({ status: 'ok', error: undefined });
      const summarySlug = String(rerun.details.summary_slug);
      expect(await engine.readPageSnapshot(summarySlug, { sourceId })).toBeNull();
      expect(existsSync(join(root, `${summarySlug}.md`))).toBe(false);
    } finally {
      await cleanupRule();
    }
  });
}, 120_000);

test('#10933 security: unmanaged brain with owner-only folder rule excludes owner-only outputs from shared summary', async () => {
  await fixture(async ({ engine, sourceId, root, opts }) => {
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      const report = await runPhaseSynthesize(engine, opts);
      expect({ status: report.status, error: report.error }).toEqual({ status: 'ok', error: undefined });
      const [{ n: managedPostprocessRows }] = await engine.executeRaw<{ n: number }>(
        "SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = $1 AND intent->>'kind' = 'managed_maintenance_page'",
        [sourceId],
      );
      expect(managedPostprocessRows).toBe(0);
      const summarySlug = String(report.details.summary_slug);
      expect(await engine.readPageSnapshot(summarySlug, { sourceId })).toBeNull();
      expect(existsSync(join(root, `${summarySlug}.md`))).toBe(false);
    } finally {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      await cleanupRule();
    }
  });
}, 120_000);

test('#10933 security: writeSummaryPage scrubs newly restricted earlierRuns links and summaryProvenanceLines omits owner-only counts', async () => {
  await fixture(async ({ engine, sourceId, root }) => {
    const summarySlug = 'dream-cycle-summaries/2026-12-16';
    const publicSlug = 'wiki/originals/public-sample-1';
    const secretSlug = 'wiki/personal/reflections/secret-1';
    const seedPage = async (slug: string, title: string, body: string) => {
      await submitPageMutation(
        {
          engine, sourceId, remote: false as const, config: { engine: engine.kind, embedding_disabled: true },
          dryRun: false, logger: { info() {}, warn() {}, error() {} },
        } as never,
        {
          operation: 'put_page',
          params: {
            slug,
            source_id: sourceId,
            request_id: randomUUID(),
            content: `---\ntitle: ${title}\ntype: note\ndream_generated: true\ndream_cycle_date: "2026-12-16"\n---\n\n${body}\n`,
          },
        },
      );
    };
    await seedPage(publicSlug, 'Public Sample 1', 'Public content.');
    await seedPage(secretSlug, 'Secret Reflection 1', 'Owner-only reflection.');
    await seedPage(summarySlug, 'Dream cycle 2026-12-16', `# Dream cycle 2026-12-16\n\n## Pages\n\n- [[${secretSlug}]]`);
    const cleanupRule = await installOwnerOnlyReflectionsRule(engine, sourceId);
    try {
      const { maintenancePreflight } = await import('../src/core/persistence/prepared-maintenance.ts');
      const maintenance = await maintenancePreflight(engine, sourceId);
      const summaryRev = (await engine.readPageSnapshot(summarySlug, { sourceId }))?.revision ?? null;
      const writeSummaryPage = (synthTesting as unknown as {
        writeSummaryPage: (
          eng: BrainEngine,
          dir: string,
          slug: string,
          date: string,
          written: string[],
          outcomes: Array<{ jobId: number; status: string }>,
          srcId?: string,
          sig?: AbortSignal,
          maint?: typeof maintenance,
          expectedRev?: string | null,
        ) => Promise<void>;
      }).writeSummaryPage;
      await writeSummaryPage(engine, root, summarySlug, '2026-12-16', [publicSlug], [{ jobId: 1, status: 'completed' }], sourceId, undefined, maintenance, summaryRev);
      const updated = (await engine.readPageSnapshot(summarySlug, { sourceId }))!;
      expect(updated.page.compiled_truth).toContain(`- [[${publicSlug}]]`);
      expect(updated.page.compiled_truth).not.toContain(secretSlug);
      const [{ n: secretEdges }] = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM derivation_inputs di
           JOIN pages tgt ON tgt.id::text = di.derived_id
           JOIN pages src ON src.id::text = di.input_id
          WHERE di.derived_table = 'pages' AND di.input_table = 'pages'
            AND tgt.source_id = $1 AND tgt.slug = $2 AND src.slug = $3`,
        [sourceId, summarySlug, secretSlug],
      );
      expect(secretEdges).toBe(0);

      // Provenance count omits owner-only dream_generated pages
      const extraPublicSlugs: string[] = [publicSlug];
      for (let i = 2; i <= 21; i++) {
        const s = `wiki/originals/public-sample-${i}`;
        extraPublicSlugs.push(s);
        await seedPage(s, `Public Sample ${i}`, `Public content ${i}.`);
      }
      const provLines = await summaryProvenanceLines(engine, {
        sourceId,
        cycleDate: '2026-12-16',
        summarySlug,
        writtenSlugs: extraPublicSlugs,
      });
      expect(provLines.join('\n')).toContain('returns 21 page(s)');
      expect(provLines.join('\n')).not.toContain('returns 22 page(s)');
    } finally {
      await cleanupRule();
    }
  });
}, 120_000);
