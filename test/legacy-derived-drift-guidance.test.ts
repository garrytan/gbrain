import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { holdLine } from '../src/commands/sync-diagnostics.ts';
import { cliRenderContext, renderAction, type Action } from '../src/core/agent-output.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { readGitHoldStatuses } from '../src/core/persistence/connector-status.ts';
import { fileHeldField, readHeldPages } from '../src/core/persistence/held-reads.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { runReconcileAudit } from '../src/core/persistence/reconcile-audit.ts';
import { runReconcilePreview } from '../src/core/persistence/reconcile.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { makeGitFixture } from './helpers/git-fixture.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const sourceId = 'default';
const summary = 'dream-cycle-summaries/2031-04-05';
const sync = { sourceId, noPull: true, noEmbed: true, noExtract: true };

function setup(slugs: string[], recorded?: string) {
  return async ({ root, engine }: { root: string; engine: BrainEngine }) => {
    const repo = await makeGitFixture(root);
    writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  db_only:\n    - concepts/\n');
    for (const slug of slugs) {
      const path = `${slug}.md`;
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), '---\ntype: note\ntitle: Example index\ntags: [dream-cycle]\n---\n\nOne entry.\n');
      await engine.putPage(slug, { type: 'note', title: 'Example index', compiled_truth: 'One entry.', frontmatter: {},
        ...(slug === recorded ? { source_path: path } : {}) }, { sourceId });
    }
    repo.commitAll('Add example notes');
  };
}

async function refused(engine: BrainEngine, slug: string, adopt = false) {
  try {
    await runReconcilePreview(engine, { source_id: sourceId, slug, adopt_slug_path: adopt });
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    expect(error.code).toBe('source_changed');
    return error;
  }
  throw new Error('Expected source_changed');
}

function checkAdvice(action: Action) {
  const fix = renderAction(action, cliRenderContext());
  expect(fix.next).toBe('ask_user');
  expect(fix.user_message).toContain('both copies');
  expect(fix.why).toContain('no recorded');
  expect(JSON.stringify(fix)).not.toMatch(/--prefer|--adopt-slug-path|--apply|retry-held/);
  expect(fix.then).toBeUndefined();
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  test(`[${backend}] tracked derived file with no page origin: keep both copies and stop at owner review`, () => managedBrain(async ({ root, engine, ctx }) => {
    const state = async () => ({
      page: await engine.readPageSnapshot(summary, { sourceId }),
      bytes: readFileSync(join(root, `${summary}.md`), 'utf8'),
      head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }),
      holds: Array.from(await engine.executeRaw("SELECT completed_keys FROM op_checkpoints WHERE op='sync-hold'")),
    });
    const before = await state();
    expect((await performManagedSync(engine, { ...sync, dryRun: true })).modified).toBe(1);
    const audit = await withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), () =>
      runReconcileAudit(engine, { source_id: sourceId }));
    expect(audit.findings[0]!.suggestion).toContain('both copies');
    expect(await state()).toEqual(before);
    const result = await performManagedSync(engine, sync);
    const held = await state();
    expect(held.holds).toHaveLength(1);
    expect(JSON.stringify(held.holds)).not.toContain('unrecorded_origin');
    expect(held.page!.revision).toBe(before.page!.revision);
    expect(held.page!.page.source_path).toBeNull();
    expect(held.bytes).toBe(before.bytes);
    expect(held.head).toBe(before.head);
    expect(result.held![0]).toMatchObject({ code: 'file_drift', side: 'unknown', slug: summary });
    checkAdvice(result.held![0]!.fix);
    expect(holdLine(result.held![0]!, 'Held')).toContain('both copies');
    expect(result.holds_fix!.why).not.toContain('--prefer');
    const listing = (await readGitHoldStatuses(engine, [sourceId])).get(sourceId)!;
    checkAdvice(listing.items[0]!.fix);
    const status = await readSyncStatus(engine, sourceId, { detail: false });
    expect(status.holds[0]!.safe_actions).toEqual(['none']);
    checkAdvice(status.holds[0]!.fix);
    checkAdvice(status.next!);
    const pageId = held.page!.page.id;
    const heldPage = (await readHeldPages(engine, [pageId])).get(pageId)!;
    checkAdvice(fileHeldField(heldPage, false).fix);
    expect(JSON.stringify(fileHeldField(heldPage, true))).not.toContain(summary);
    await withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () => {
      for (const adopt of [false, true]) {
        const error = await refused(engine, summary, adopt);
        expect(error.suggestion).not.toContain('--adopt-slug-path');
        checkAdvice(error.fix!);
      }
      const audit = await runReconcileAudit(engine, { source_id: sourceId, classify: true });
      expect(audit.findings[0]!.suggestion).toContain('both copies');
      const runner = await repairRunner(engine, { apply: false, logger: ctx.logger });
      for (const prefer of [undefined, 'file', 'database'] as const) {
        const plan = await runner.run('file-drift', await resolveRepairScope(engine, sourceId), {
          explicit: true, sourceFlag: sourceId, slugs: [summary], ...(prefer ? { prefer } : {}),
        });
        expect(plan.affected).toBe(0);
        expect(plan.residuals).toEqual(prefer ? { refused_source_changed: 1 } : { unknown: 1 });
        expect(JSON.stringify(plan.listing)).toContain('no recorded');
      }
    });
    expect(await state()).toEqual(held);
  }, { databaseUrl, setup: setup([summary]) }), 60_000);

  test(`[${backend}] a recorded summary, ordinary note and declared DB-only page retain distinct guidance`, () => managedBrain(async ({ engine }) => {
    const result = await performManagedSync(engine, sync);
    const recorded = result.held!.find(h => h.slug === summary)!;
    expect(recorded.fix.argv).toContain('--prefer');
    expect(result.held!.find(h => h.slug === 'notes/example')!.fix.argv).toContain('--prefer');
    await withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () => {
      expect((await runReconcilePreview(engine, { source_id: sourceId, slug: summary })).preview).toBeDefined();
      expect((await refused(engine, 'notes/example')).suggestion).toContain('--adopt-slug-path');
      expect((await runReconcilePreview(engine, { source_id: sourceId, slug: 'notes/example', adopt_slug_path: true })).preview).toBeDefined();
      const declared = await refused(engine, 'concepts/example');
      expect(declared.suggestion).toContain('storage.db_only');
      expect(declared.suggestion).not.toContain('--adopt-slug-path');
      expect((await engine.getPage('notes/example', { sourceId }))!.source_path).toBeNull();
    });
  }, { databaseUrl, setup: setup([summary, 'notes/example', 'concepts/example'], summary) }), 60_000);
}
