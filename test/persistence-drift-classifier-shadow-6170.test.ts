/**
 * GST-6170: Layer 1 (#11263) drift_classifier_shadow & multi-verb routing regressions.
 *
 * Pins:
 *  1. Read-only prepareFileTarget probes (liveFileDrift, ConceptDriftSkips, synthesize_concepts)
 *     never fabricate op=put_page shadow telemetry or run mutation-path drift recovery.
 *  2. classifyFileDrift names db_diverged_from_committed_head (HEAD === sources.last_commit, DB diverged)
 *     and conversion_or_crlf explicitly instead of leaking unclassified_fallback, while keeping both
 *     non-hard-safety so legacy #6693 / #8109 fallbacks still work.
 *  3. concepts/* declared db_only in gbrain.yml are not falsely skipped by ConceptDriftSkips.
 *  4. persistence.drift_classifier_shadow observes sync_lag_file_ahead even with fast_import_ahead=false,
 *     keeps emitting when active switches are also ON, covers batched add_timeline_entry (submitPageMutations)
 *     and submit_job (publishMaintenancePage / publishMaintenancePages), edit_page, put_page, remember,
 *     extract_facts, non-classified source_changed causes (canonical_file_missing, sync_held, occupied),
 *     and post-prepare localEditRefusal in coordinator.ts.
 *  5. Independent single-page batches (batch:*, maintenance:*) recover via fast_import_ahead and
 *     uncommitted_precheck while sync:*, import:*, and generation:* remain excluded.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError, type OperationContext } from '../src/core/ops/contract.ts';
import { preparePageAdmission, submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { submitPageMutations } from '../src/core/persistence/page-batch.ts';
import { submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import { maintenancePreflight, publishMaintenancePage, publishMaintenancePages } from '../src/core/persistence/prepared-maintenance.ts';
import { prepareManagedFactsSession, publishManagedFacts } from '../src/core/persistence/facts-maintenance.ts';
import { liveFileDrift } from '../src/core/persistence/drift-conflicts.ts';
import { runPhaseSynthesizeConcepts } from '../src/core/cycle/synthesize-concepts.ts';
import { canFastImportOperation, checkMaintenanceDriftAdmission, classifyFileDrift, classifyPostPrepareDrift, isHardSafetyDivergence } from '../src/core/persistence/drift-classify.ts';
import { executeClaimedGroup } from '../src/core/persistence/group-publish.ts';
import { clearGitHold, readGitHold, writeGitHold } from '../src/core/persistence/sync-holds.ts';
import { submitPageBatch } from '../src/core/persistence/page-batch.ts';
import { finishUnpublishedFailure, publishMutation } from '../src/core/persistence/coordinator.ts';
import { disposePersistenceConsumer, preparePersistedMutation } from '../src/core/persistence/service.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { uncommittedPrecheckSeams } from '../src/core/persistence/uncommitted-precheck.ts';
import { performSync } from '../src/commands/sync.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { testBackends } from './helpers/test-backends.ts';

const aliceSlug = 'people/alice-example';
const bobSlug = 'people/bob-example';
const conceptSlug = 'concepts/example-topic';

const setup = ({ root }: { root: string }) => {
  writeFileSync(join(root, '.gitignore'), '\n');
  durableGitRepo(root, ['.gitignore']);
};

const pagePath = (root: string, slug: string) => join(root, `${slug}.md`);

function conceptMarkdown(narrative: string, hash: string): string {
  return `---\ntype: concept\ntitle: example topic\nsynthesized_by: synthesize_concepts-v0.41\nsynthesis_mode: llm\nmember_hash: ${hash}\nvisibility: world\ntier: T2\n---\n\n${narrative}\n`;
}

const conceptAtoms = (variant: string) => Array.from({ length: 5 }, (_, i) => ({
  slug: `atoms/example-${i}`,
  title: `Example ${i}`,
  body: `Observation ${i} ${variant}.`,
  concept_refs: ['example-topic'],
  visibility: 'world' as const,
}));

async function captureShadowLines<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: typeof process.stderr.write }).write = ((chunk: unknown, ...rest: unknown[]) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    for (const line of text.split('\n')) {
      if (line.includes('[persistence] phase=drift_shadow')) lines.push(line);
    }
    return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  try {
    const result = await run();
    return { result, lines };
  } finally {
    (process.stderr as { write: typeof process.stderr.write }).write = origWrite;
  }
}

async function seedPageAndSync(engine: BrainEngine, ctx: OperationContext, root: string, slug: string, content: string) {
  await submitPageMutation(ctx, {
    operation: 'put_page',
    params: { slug, request_id: randomUUID(), content },
  });
  await settleManagedGitEffects(engine);
  await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
}

function commitExternalAppend(root: string, slug: string, extraLine: string) {
  const file = pagePath(root, slug);
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n${extraLine}\n`);
  git(root, 'add', '--', `${slug}.md`);
  git(root, 'commit', '-q', '-m', `external ${slug}`);
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;

  describe(`GST-6170 drift classifier shadow & multi-verb routing (${backend})`, () => {
    test('read-only probes (liveFileDrift / synthesize_concepts) emit zero shadow lines; DB-diverged committed HEAD and CRLF classify without unclassified_fallback', () => managedBrain(async ({ engine, ctx, root }) => {
      for (const atom of conceptAtoms('one')) {
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug: atom.slug, request_id: randomUUID(), content: `---\ntype: atom\ntitle: ${atom.title}\n---\n${atom.body}\n` },
        });
      }
      await seedPageAndSync(engine, ctx, root, conceptSlug, conceptMarkdown('Initial narrative.', 'stale-hash'));

      // Simulate DB diverging from committed HEAD === sources.last_commit (the concepts/* production state).
      commitExternalAppend(root, conceptSlug, 'Committed concept line already at last_commit.');
      const headAtLastCommit = git(root, 'rev-parse', 'HEAD').trim();
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw("UPDATE sources SET last_commit=$1 WHERE id='default'", [headAtLastCommit]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

      await engine.setConfig('persistence.drift_classifier_shadow', 'true');
      resetWriteSwitches();

      // 1. Read-only liveFileDrift & repeated synthesize_concepts cycles emit ZERO shadow lines (no fake op=put_page spam),
      // while ConceptDriftSkips still skips the drifted concept before any LLM call (#6643 B1).
      let llmCalls = 0;
      const chat = (async () => {
        llmCalls++;
        return { text: 'Paid narrative.', usage: { input_tokens: 10, output_tokens: 10 }, model: 'anthropic:claude-sonnet-4-6', stopReason: 'end' };
      }) as never;

      const probeCapture = await captureShadowLines(async () => {
        const live = await liveFileDrift(engine, 'default', conceptSlug);
        expect(live.still_present).toBe(true);
        for (const cycle of [1, 2]) {
          const res = await runPhaseSynthesizeConcepts(engine, { _atoms: conceptAtoms(`cycle-${cycle}`), sourceId: 'default', brainDir: root, _chat: chat });
          expect((res.details as Record<string, unknown>).skipped_file_drift).toEqual([conceptSlug]);
        }
      });
      expect(llmCalls).toBe(0);
      expect(probeCapture.lines).toEqual([]);

      // 2. Real put_page & edit_page writes against that same DB-diverged concept emit explicit db_diverged_from_committed_head (never unclassified_fallback).
      const snap = (await engine.readPageSnapshot(conceptSlug, { sourceId: 'default' }))!;
      const writeCapture = await captureShadowLines(async () => {
        await expect(submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug: conceptSlug, request_id: randomUUID(), expected_revision: snap.revision, content: conceptMarkdown('Updated narrative.', 'new-hash') },
        })).rejects.toMatchObject({ code: 'source_changed' });
        await expect(submitPageMutation(ctx, {
          operation: 'edit_page',
          params: { slug: conceptSlug, request_id: randomUUID(), expected_revision: snap.revision, edits: [{ old_text: 'Initial narrative.', new_text: 'Edited narrative.' }] },
        })).rejects.toMatchObject({ code: 'source_changed' });
      });
      expect(writeCapture.lines.some(l => l.includes(`slug=${conceptSlug} op=put_page kind=true_divergence reason=db_diverged_from_committed_head`))).toBe(true);
      expect(writeCapture.lines.some(l => l.includes(`slug=${conceptSlug} op=edit_page kind=true_divergence reason=db_diverged_from_committed_head`))).toBe(true);
      expect(writeCapture.lines.some(l => l.includes('unclassified_fallback'))).toBe(false);
      expect(isHardSafetyDivergence('db_diverged_from_committed_head')).toBe(false);

      // 3. conversion_or_crlf (* text=auto CRLF on disk) returns explicit reason=conversion_or_crlf (non-hard-safety, never unclassified_fallback).
      await seedPageAndSync(engine, ctx, root, aliceSlug, '---\ntype: person\ntitle: Alice Example\n---\n\nBase body.\n');
      writeFileSync(join(root, '.gitattributes'), '* text=auto\n');
      git(root, 'add', '--', '.gitattributes');
      git(root, 'commit', '-q', '-m', 'text auto');
      const aliceFile = pagePath(root, aliceSlug);
      writeFileSync(aliceFile, readFileSync(aliceFile, 'utf8').replace(/\n/g, '\r\n').replace('Base body.', 'Base body.\r\nExtra CRLF line.'));
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
      const aliceSnap = (await engine.readPageSnapshot(aliceSlug, { sourceId: 'default' }))!;
      const crlfVerdict = await classifyFileDrift(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id, binding,
        root, path: aliceFile, slug: aliceSlug, operation: 'remember', snapshot: aliceSnap, fastImportEnabled: true,
      });
      expect(crlfVerdict).toEqual({ kind: 'true_divergence', reason: 'conversion_or_crlf' });
      expect(isHardSafetyDivergence('conversion_or_crlf')).toBe(false);
    }, { setup, databaseUrl }), 120_000);

    test('db_only concepts/* page with stale disk file is not falsely skipped by ConceptDriftSkips', () => managedBrain(async ({ engine, ctx, root }) => {
      for (const atom of conceptAtoms('dbonly')) {
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug: atom.slug, request_id: randomUUID(), content: `---\ntype: atom\ntitle: ${atom.title}\n---\n${atom.body}\n` },
        });
      }
      await seedPageAndSync(engine, ctx, root, conceptSlug, conceptMarkdown('Initial narrative.', 'stale-hash'));
      // Declare concepts/ as db_only in gbrain.yml and leave drifted bytes on disk.
      writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  db_only:\n    - concepts/\n');
      writeFileSync(pagePath(root, conceptSlug), conceptMarkdown('Stale disk copy that differs.', 'stale-hash'));

      const chat = (async () => ({
        text: 'Fresh synthesized narrative.',
        usage: { input_tokens: 10, output_tokens: 10 },
        model: 'anthropic:claude-sonnet-4-6',
        stopReason: 'end',
      })) as never;

      const res = await runPhaseSynthesizeConcepts(engine, { _atoms: conceptAtoms('dbonly-next'), sourceId: 'default', brainDir: root, _chat: chat });
      expect((res.details as Record<string, unknown>).skipped_file_drift ?? []).toEqual([]);
      const updated = (await engine.getPage(conceptSlug, { sourceId: 'default' }))!;
      expect(updated.compiled_truth).toContain('Fresh synthesized narrative.');
    }, { setup, databaseUrl }), 120_000);

    test('shadow mode observes sync_lag_file_ahead, uncommitted_local_edit, frontmatter_only_drift, and non-classified causes across batched add_timeline_entry, submit_job, remember, edit_page, and put_page', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedPageAndSync(engine, ctx, root, aliceSlug, '---\ntype: person\ntitle: Alice Example\n---\n\nBase body.\n');
      await seedPageAndSync(engine, ctx, root, bobSlug, '---\ntype: person\ntitle: Bob Example\n---\n\nBob body.\n');
      await engine.setConfig('persistence.drift_classifier_shadow', 'true');
      resetWriteSwitches();

      // Case 1: Committed HEAD ahead of sources.last_commit -> shadow MUST classify sync_lag_file_ahead
      // (even though fast_import_ahead is OFF!) for batched add_timeline_entry (submitPageMutations),
      // standalone add_timeline_entry, remember, edit_page, put_page(expected_revision), and submit_job.
      commitExternalAppend(root, aliceSlug, 'Committed note ahead of sync.');
      const aliceSnap = (await engine.readPageSnapshot(aliceSlug, { sourceId: 'default' }))!;
      const authority = (await maintenancePreflight(engine, 'default', root))!;

      const lagCapture = await captureShadowLines(async () => {
        // Batched add_timeline_entry (exact enrichment-service.ts path -> intent.page_batch -> batch:* group key!)
        const batchOut = await submitPageMutations(ctx, [{
          operation: 'add_timeline_entry',
          params: { slug: aliceSlug, date: '2026-12-09', summary: 'Batched timeline hit', source: 'enrichment' },
        }]);
        expect('error' in batchOut[0]!).toBe(true);
        expect((batchOut[0] as { error: { code?: string } }).error.code).toBe('source_changed');

        // Standalone remember
        await expect(submitRememberMutation(ctx, {
          fact: 'Remember during sync lag', entity: aliceSlug, provenance: 'test', visibility: 'world',
        })).rejects.toMatchObject({ code: 'source_changed' });

        // edit_page
        await expect(submitPageMutation(ctx, {
          operation: 'edit_page',
          params: { slug: aliceSlug, request_id: randomUUID(), expected_revision: aliceSnap.revision, edits: [{ old_text: 'Base body.', new_text: 'Edited body.' }] },
        })).rejects.toMatchObject({ code: 'source_changed' });

        // put_page with expected_revision -> sync_lag_file_ahead
        await expect(submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug: aliceSlug, request_id: randomUUID(), expected_revision: aliceSnap.revision, content: '---\ntype: person\ntitle: Alice Example\n---\n\nNew body.\n' },
        })).rejects.toMatchObject({ code: 'source_changed' });

        // submit_job (publishMaintenancePage)
        await expect(publishMaintenancePage(engine, authority, aliceSlug, '---\ntype: person\ntitle: Alice Example\n---\n\nMaint body.\n', {
          expectedRevision: aliceSnap.revision,
        })).rejects.toMatchObject({ code: 'source_changed' });

        // extract_facts (managed_facts_entity)
        const [seedReq] = await engine.executeRaw<{ id: string }>("SELECT id FROM persistence_requests WHERE source_id='default' AND slug=$1 AND state='committed' ORDER BY sequence DESC LIMIT 1", [aliceSlug]);
        const factsCtx = { engine, config: ctx.config, sourceId: 'default', source: 'mcp:put_page' as const, sessionId: null, persistenceRequestId: seedReq.id, mode: 'inline' as const, remote: false };
        const factsSession = (await prepareManagedFactsSession(factsCtx, { turnText: aliceSnap.page.compiled_truth, pageSlug: aliceSlug }))!;
        await expect(publishManagedFacts(engine, factsSession, factsCtx, [{
          fact: 'Alice Example works at Acme Example.', entity_slug: aliceSlug, kind: 'fact', source: 'mcp:put_page', confidence: 1, notability: 'high', embedding: null,
        }], 'world', aliceSlug)).rejects.toMatchObject({ code: 'source_changed' });
      });

      expect(lagCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=add_timeline_entry kind=sync_lag_file_ahead`))).toBe(true);
      expect(lagCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=remember kind=sync_lag_file_ahead`))).toBe(true);
      expect(lagCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=edit_page kind=sync_lag_file_ahead`))).toBe(true);
      expect(lagCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=put_page kind=sync_lag_file_ahead`))).toBe(true);
      expect(lagCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=submit_job kind=sync_lag_file_ahead`))).toBe(true);
      expect(lagCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=extract_facts kind=sync_lag_file_ahead`))).toBe(true);
      expect(lagCapture.lines.some(l => l.includes('multi_page_or_batch'))).toBe(false);

      // Sync and settle replayed git effects so aliceSlug is clean again, then test uncommitted_local_edit & frontmatter_only_drift on batched add_timeline_entry.
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      await settleManagedGitEffects(engine);
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      const cleanAlice = readFileSync(pagePath(root, aliceSlug), 'utf8');

      // Case 2: Fresh uncommitted body edit on disk -> batched add_timeline_entry logs uncommitted_local_edit.
      writeFileSync(pagePath(root, aliceSlug), `${cleanAlice}\nUncommitted local line.\n`);
      const dirtyCapture = await captureShadowLines(async () => {
        const res = await submitPageMutations(ctx, [{
          operation: 'add_timeline_entry',
          params: { slug: aliceSlug, date: '2026-12-09', summary: 'Dirty timeline hit', source: 'enrichment' },
        }]);
        expect('error' in res[0]!).toBe(true);
      });
      expect(dirtyCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=add_timeline_entry kind=uncommitted_local_edit`))).toBe(true);

      // Case 3: Uncommitted ordinary frontmatter-only edit -> batched add_timeline_entry logs frontmatter_only_drift and splices cleanly via #8109.
      writeFileSync(pagePath(root, aliceSlug), cleanAlice.replace('title: Alice Example\n', 'title: Alice Example\ncustom_note: keep-me\n'));
      const fmCapture = await captureShadowLines(async () => {
        const res = await submitPageMutations(ctx, [{
          operation: 'add_timeline_entry',
          params: { slug: aliceSlug, date: '2026-12-09', summary: 'Frontmatter splice hit', source: 'enrichment' },
        }]);
        expect('response' in res[0]!).toBe(true);
      });
      expect(fmCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=add_timeline_entry kind=frontmatter_only_drift`))).toBe(true);
      expect(readFileSync(pagePath(root, aliceSlug), 'utf8')).toContain('custom_note: keep-me');

      // Case 4: Non-classified source_changed causes (sync_held, canonical_file_missing, occupied) also emit explicit shadow reasons on real writes.
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
      const bobClean = readFileSync(pagePath(root, bobSlug), 'utf8');
      writeFileSync(pagePath(root, bobSlug), `${bobClean}\nHeld drift.\n`);
      await writeGitHold(engine, {
        source_id: 'default', incarnation: src.incarnation, path: `${bobSlug}.md`, source_path: `${bobSlug}.md`,
        slug: bobSlug, page_id: null, code: 'invalid_frontmatter', message: 'held', observed_at: new Date().toISOString(),
        upstream_version: 'v1', run_id: randomUUID(), mode: 'managed', meta: { recovery_version: 1 },
      });
      const nonClassCapture = await captureShadowLines(async () => {
        await expect(submitRememberMutation(ctx, {
          fact: 'Blocked by hold', entity: bobSlug, provenance: 'test', visibility: 'world',
        })).rejects.toMatchObject({ code: 'source_changed' });
        await clearGitHold(engine, { sourceId: 'default', incarnation: src.incarnation, path: `${bobSlug}.md`, observedAt: new Date(Date.now() + 1000).toISOString() });
        unlinkSync(pagePath(root, bobSlug));
        await expect(submitRememberMutation(ctx, {
          fact: 'Blocked by missing file', entity: bobSlug, provenance: 'test', visibility: 'world',
        })).rejects.toMatchObject({ code: 'source_changed' });
      });
      expect(nonClassCapture.lines.some(l => l.includes(`slug=${bobSlug} op=remember kind=true_divergence reason=sync_held`))).toBe(true);
      expect(nonClassCapture.lines.some(l => l.includes(`slug=${bobSlug} op=remember kind=true_divergence reason=canonical_file_missing`))).toBe(true);
    }, { setup, databaseUrl }), 120_000);

    test('active fast_import_ahead + shadow recover batched add_timeline_entry, publishMaintenancePages submit_job, and post-prepare drift while keeping sync/import/generation excluded', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedPageAndSync(engine, ctx, root, aliceSlug, '---\ntype: person\ntitle: Alice Example\n---\n\nBase alice.\n');
      await seedPageAndSync(engine, ctx, root, bobSlug, '---\ntype: person\ntitle: Bob Example\n---\n\nBase bob.\n');

      // 1. Verify sync:*, import:*, and generation:* group keys stay excluded while batch:* and maintenance:* classify.
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
      commitExternalAppend(root, aliceSlug, 'External committed line for batch recovery.');
      const aliceSnap = (await engine.readPageSnapshot(aliceSlug, { sourceId: 'default' }))!;
      for (const excludedKey of ['sync:g1', 'import:i1', 'generation:gen1']) {
        const v = await classifyFileDrift(engine, {
          sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id, binding,
          root, path: pagePath(root, aliceSlug), slug: aliceSlug, operation: 'add_timeline_entry',
          snapshot: aliceSnap, publicationGroupKey: excludedKey, fastImportEnabled: true,
        });
        expect(v).toEqual({ kind: 'excluded', reason: 'multi_page_or_batch' });
      }
      for (const allowedKey of ['batch:b1', 'maintenance:m1']) {
        const v = await classifyFileDrift(engine, {
          sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id, binding,
          root, path: pagePath(root, aliceSlug), slug: aliceSlug,
          operation: allowedKey.startsWith('batch:') ? 'add_timeline_entry' : 'submit_job',
          intentKind: allowedKey.startsWith('maintenance:') ? 'managed_maintenance_page' : null,
          expectedRevisionSet: true,
          snapshot: aliceSnap, publicationGroupKey: allowedKey, fastImportEnabled: true,
        });
        expect(v.kind).toBe('sync_lag_file_ahead');
      }

      // 2. Active fast_import_ahead + shadow BOTH ON: batched submitPageMutations (1 drifted + 1 clean)
      // MUST emit shadow telemetry (not silenced!) AND both entries succeed with fast_imported_head!
      await engine.setConfig('persistence.fast_import_ahead', 'true');
      await engine.setConfig('persistence.drift_classifier_shadow', 'true');
      resetWriteSwitches();

      const activeCapture = await captureShadowLines(async () => {
        const outcomes = await submitPageMutations(ctx, [
          { operation: 'add_timeline_entry', params: { slug: aliceSlug, date: '2026-12-09', summary: 'Alice recovered in batch', source: 'enrichment' } },
          { operation: 'add_timeline_entry', params: { slug: bobSlug, date: '2026-12-09', summary: 'Bob clean in batch', source: 'enrichment' } },
        ]);
        expect('response' in outcomes[0]!).toBe(true);
        expect('response' in outcomes[1]!).toBe(true);
        expect((outcomes[0] as { response: Record<string, unknown> }).response.status).toBe('ok');
        expect((outcomes[1] as { response: Record<string, unknown> }).response.status).toBe('ok');
      });
      expect(activeCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=add_timeline_entry kind=sync_lag_file_ahead`))).toBe(true);
      const aliceAfter = readFileSync(pagePath(root, aliceSlug), 'utf8');
      expect(aliceAfter).toContain('External committed line for batch recovery.');
      expect(aliceAfter).toContain('Alice recovered in batch');

      // 3. Active fast_import_ahead on publishMaintenancePages (submit_job managed_maintenance_page):
      // external commit ahead of sync -> pre-admission allows Layer 1 recovery -> fast_import_head imports HEAD -> stale plan ends revision_conflict (NOT source_changed!).
      await settleManagedGitEffects(engine);
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      const bobSnapBefore = (await engine.readPageSnapshot(bobSlug, { sourceId: 'default' }))!;
      commitExternalAppend(root, bobSlug, 'External committed line before maintenance.');
      const authority = (await maintenancePreflight(engine, 'default', root))!;
      const maintOut = await publishMaintenancePages(engine, authority, [{
        slug: bobSlug,
        content: '---\ntype: person\ntitle: Bob Example\n---\n\nStale maintenance body.\n',
        expectedRevision: bobSnapBefore.revision,
      }]);
      expect('error' in maintOut[0]!).toBe(true);
      expect((maintOut[0] as { error: { code?: string } }).error.code).toBe('revision_conflict');
      const bobAfterImport = (await engine.getPage(bobSlug, { sourceId: 'default' }))!;
      expect(`${bobAfterImport.compiled_truth}\n${bobAfterImport.timeline}`).toContain('External committed line before maintenance.');

      // 4. Active uncommitted_precheck on batched submitPageMutations: dirty file commits during probe -> succeeds cleanly.
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      await engine.setConfig('persistence.uncommitted_precheck', 'true');
      resetWriteSwitches();
      const bobBase = readFileSync(pagePath(root, bobSlug), 'utf8');
      writeFileSync(pagePath(root, bobSlug), `${bobBase}\nTransient uncommitted edit.\n`);
      uncommittedPrecheckSeams.pollIntervalMs = 20;
      const commitTimer = setTimeout(() => {
        git(root, 'add', '--', `${bobSlug}.md`);
        git(root, 'commit', '-q', '-m', 'commit during batch precheck');
      }, 80);
      try {
        const precheckOut = await submitPageMutations(ctx, [{
          operation: 'add_timeline_entry',
          params: { slug: bobSlug, date: '2026-12-09', summary: 'After batch uncommitted precheck', source: 'enrichment' },
        }]);
        expect('response' in precheckOut[0]!).toBe(true);
        expect((precheckOut[0] as { response: Record<string, unknown> }).response.status).toBe('ok');
      } finally {
        clearTimeout(commitTimer);
        uncommittedPrecheckSeams.pollIntervalMs = undefined;
      }

      // 5. Post-prepare localEditRefusal (coordinator.ts: file changed between prepare and publish at unchanged revision):
      // finishUnpublishedFailure classifies via the shared Layer 1 classifier, logs shadow, runs fast_import_head, and releases caller to replay!
      await settleManagedGitEffects(engine);
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      await disposePersistenceConsumer(engine);
      const adm = await preparePageAdmission(ctx, {
        operation: 'add_timeline_entry',
        params: { slug: bobSlug, date: '2026-12-09', summary: 'Post-prepare race entry', source: 'enrichment', request_id: randomUUID() },
      });
      const bobRow = await admitWrite(engine, adm.admission!);
      const claimed = (await claimNextWrite(engine, localHostId()))!;
      expect(claimed.id).toBe(bobRow.id);
      const prepared = await preparePersistedMutation(engine, claimed, { engine: engine.kind } as never);
      // File changes via an external commit AFTER prepare, BEFORE publishMutation acquires the lock!
      commitExternalAppend(root, bobSlug, 'Committed between prepare and publish.');
      const postPrepCapture = await captureShadowLines(async () => {
        const finished = await publishMutation(engine, claimed, prepared, localHostId());
        // publishMutation -> finishUnpublishedFailure -> classifyPostPrepareDrift -> fast_import_head imports HEAD and releases caller to queued!
        expect(finished.state).toBe('queued');
      });
      expect(postPrepCapture.lines.some(l => l.includes(`slug=${bobSlug} op=add_timeline_entry kind=sync_lag_file_ahead`))).toBe(true);
      // Re-claim and publish the released add_timeline_entry: succeeds cleanly preserving both the post-prepare commit and the new entry.
      const reclaimed = (await claimNextWrite(engine, localHostId()))!;
      expect(reclaimed.id).toBe(bobRow.id);
      const reprepared = await preparePersistedMutation(engine, reclaimed, { engine: engine.kind } as never);
      const committed = await publishMutation(engine, reclaimed, reprepared, localHostId());
      expect(committed.state).toBe('committed');
      const bobFinal = readFileSync(pagePath(root, bobSlug), 'utf8');
      expect(bobFinal).toContain('Committed between prepare and publish.');
      expect(bobFinal).toContain('Post-prepare race entry');
    }, { setup, databaseUrl }), 120_000);

    test('post-prepare drift preserves sync holds (blocks adoption/clear), rejects cross-page companion mismatch, and shares batch wait budget across submitPageMutations & put_pages', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedPageAndSync(engine, ctx, root, aliceSlug, '---\ntype: person\ntitle: Alice Example\n---\n\nBase alice.\n');
      await seedPageAndSync(engine, ctx, root, bobSlug, '---\ntype: person\ntitle: Bob Example\n---\n\nBase bob.\n');
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
      await engine.setConfig('persistence.fast_import_ahead', 'true');
      await engine.setConfig('persistence.uncommitted_precheck', 'true');
      await engine.setConfig('persistence.drift_classifier_shadow', 'true');
      await engine.setConfig('persistence.adopt_local_edits.source.default', 'true');
      resetWriteSwitches();

      // 1. red-team#1: classifyPostPrepareDrift refuses when target path belongs to another page (companion mismatch) or revision differs.
      await disposePersistenceConsumer(engine);
      const adm1 = await preparePageAdmission(ctx, {
        operation: 'add_timeline_entry',
        params: { slug: aliceSlug, date: '2026-12-09', summary: 'Cross-page guard check', source: 'enrichment', request_id: randomUUID() },
      });
      const row1 = await admitWrite(engine, adm1.admission!);
      const claimed1 = (await claimNextWrite(engine, localHostId()))!;
      const aliceSnap = (await engine.readPageSnapshot(aliceSlug, { sourceId: 'default' }))!;
      commitExternalAppend(root, bobSlug, 'Companion bob committed note.');
      const companionMismatch = await classifyPostPrepareDrift(engine, claimed1, Object.assign(new Error('source_changed'), {
        postPrepareDrift: { root, path: pagePath(root, bobSlug), pageId: aliceSnap.page.id, expectedRevision: aliceSnap.revision },
      }));
      expect(companionMismatch).toBeNull();
      // Isolate pageId & expectedRevision guards on alice's own canonical path.
      commitExternalAppend(root, aliceSlug, 'Alice external commit for identity guard check.');
      expect(await classifyPostPrepareDrift(engine, claimed1, Object.assign(new Error('source_changed'), {
        postPrepareDrift: { root, path: pagePath(root, aliceSlug), pageId: aliceSnap.page.id, expectedRevision: 'stale-revision' },
      }))).toBeNull();
      expect(await classifyPostPrepareDrift(engine, claimed1, Object.assign(new Error('source_changed'), {
        postPrepareDrift: { root, path: pagePath(root, aliceSlug), pageId: aliceSnap.page.id + 99999, expectedRevision: aliceSnap.revision },
      }))).toBeNull();

      // 2. red-team#2: sync hold on path blocks prepare, post-prepare classification, and adoption and NEVER clears the hold.
      const aliceBase = readFileSync(pagePath(root, aliceSlug), 'utf8');
      writeFileSync(pagePath(root, aliceSlug), `${aliceBase}\nUncommitted edit on held file.\n`);
      await writeGitHold(engine, {
        source_id: 'default', incarnation: src.incarnation, path: `${aliceSlug}.md`, source_path: `${aliceSlug}.md`,
        slug: aliceSlug, page_id: aliceSnap.page.id, code: 'invalid_frontmatter', message: 'held before publish',
        observed_at: new Date().toISOString(), upstream_version: 'v1', run_id: randomUUID(), mode: 'managed', meta: { recovery_version: 1 },
      });
      await expect(preparePersistedMutation(engine, claimed1, { engine: engine.kind } as never)).rejects.toMatchObject({
        code: 'source_changed', reason: 'sync_held',
      });
      const heldCapture = await captureShadowLines(async () => {
        const res = await classifyPostPrepareDrift(engine, claimed1, Object.assign(new Error('source_changed'), {
          postPrepareDrift: { root, path: pagePath(root, aliceSlug), pageId: aliceSnap.page.id, expectedRevision: aliceSnap.revision },
        }));
        expect(res).toBeNull();
      });
      expect(heldCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=add_timeline_entry kind=true_divergence reason=sync_held`))).toBe(true);
      expect(await readGitHold(engine, 'default', src.incarnation, `${aliceSlug}.md`)).not.toBeNull();
      // Step 11 outside-voice#2 & #3: 2-page managed_maintenance_move_held_fact is excluded from single-page fast-import,
      // and checkMaintenanceDriftAdmission refuses held paths with reason=sync_held before admission.
      expect(canFastImportOperation('submit_job', 'managed_maintenance_move_held_fact', true)).toBe(false);
      expect(canFastImportOperation('submit_job', 'managed_maintenance_page', true)).toBe(true);
      expect(canFastImportOperation('submit_job', 'managed_maintenance_page', false)).toBe(false);
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const maintHeldCapture = await captureShadowLines(async () => {
        const maintAdmit = await checkMaintenanceDriftAdmission(engine, {
          sourceId: 'default', sourceIncarnation: src.incarnation, binding, slug: aliceSlug,
          intent: { kind: 'managed_maintenance_page', content: aliceBase }, snapshot: aliceSnap, livePath: `${aliceSlug}.md`,
        });
        expect(maintAdmit).toBe('refuse');
      });
      expect(maintHeldCapture.lines.some(l => l.includes(`slug=${aliceSlug} op=submit_job kind=true_divergence reason=sync_held`))).toBe(true);
      // Step 11 outside-voice#1: grouped failed member keeps renewing its claim while finishUnpublishedFailure runs.
      const leaseBefore = (await engine.executeRaw<{ claim_expires_at: string | null }>('SELECT claim_expires_at::text AS claim_expires_at FROM persistence_requests WHERE id = $1', [claimed1.id]))[0]!.claim_expires_at;
      const settledGroup: string[] = [];
      let memberRenewedDuringRecovery = false;
      const origRaw = engine.executeRaw;
      (engine as { executeRaw: typeof engine.executeRaw }).executeRaw = function (this: BrainEngine, sql: string, params?: unknown[], opts?: unknown) {
        if (sql.includes('UPDATE persistence_requests') && sql.includes('claim_expires_at') && JSON.stringify(params).includes(claimed1.id)) {
          memberRenewedDuringRecovery = true;
        }
        return origRaw.call(this, sql, params as never, opts as never);
      } as typeof engine.executeRaw;
      uncommittedPrecheckSeams.pollIntervalMs = 20;
      await engine.setConfig('persistence.uncommitted_probe_ms', '150');
      resetWriteSwitches();
      try {
        await executeClaimedGroup(engine, [claimed1], {
          hostId: localHostId(),
          lease: { everyMs: 25, deadlineMs: 2_000 },
          prepare: async () => {
            // Throw a probe-eligible uncommitted_local_edit OperationError so probeUncommittedAtConsumer polls ~150ms while memberLease ticks.
            throw Object.assign(new OperationError('source_changed', 'dirty file'), {
              reason: 'uncommitted_local_edit',
              uncommittedEdit: { root, path: pagePath(root, aliceSlug), relPath: `${aliceSlug}.md` },
            });
          },
          settled: row => { settledGroup.push(row.state); },
        });
      } finally {
        delete (engine as Partial<BrainEngine>).executeRaw;
        uncommittedPrecheckSeams.pollIntervalMs = undefined;
        await engine.setConfig('persistence.uncommitted_probe_ms', '2500');
        resetWriteSwitches();
      }
      expect(leaseBefore).not.toBeNull();
      expect(memberRenewedDuringRecovery).toBe(true);
      expect(settledGroup.length).toBe(1);
      await clearGitHold(engine, { sourceId: 'default', incarnation: src.incarnation, path: `${aliceSlug}.md`, observedAt: new Date(Date.now() + 1000).toISOString() });
      writeFileSync(pagePath(root, aliceSlug), aliceBase);

      // 3. specialist-batched#1, red-team#4, & Step 11 outside-voice#5/#6: grouped submitPageMutations still probes
      // dirty files pre-admission even when adopt_local_edits is ON (0 rows admitted for dirty members) under one shared deadline.
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      const aClean = readFileSync(pagePath(root, aliceSlug), 'utf8');
      const bClean = readFileSync(pagePath(root, bobSlug), 'utf8');
      writeFileSync(pagePath(root, aliceSlug), `${aClean}\nDirty A.\n`);
      writeFileSync(pagePath(root, bobSlug), `${bClean}\nDirty B.\n`);
      const beforeRows = Number((await engine.executeRaw<{ c: number }>('SELECT COUNT(*)::int AS c FROM persistence_requests'))[0]!.c);
      uncommittedPrecheckSeams.pollIntervalMs = 25;
      const t0 = Date.now();
      try {
        const boundedCtx = { ...ctx, writeWaitMs: 350 };
        const muts = await submitPageMutations(boundedCtx, [
          { operation: 'add_timeline_entry', params: { slug: aliceSlug, date: '2026-12-09', summary: 'Budget A', source: 'enrichment' } },
          { operation: 'add_timeline_entry', params: { slug: bobSlug, date: '2026-12-09', summary: 'Budget B', source: 'enrichment' } },
        ]);
        const elapsed = Date.now() - t0;
        expect(elapsed).toBeLessThan(2000);
        expect('error' in muts[0]!).toBe(true);
        expect((muts[0] as { error: { code?: string; reason?: string; retryable?: boolean; message?: string } }).error).toMatchObject({
          code: 'source_changed', reason: 'uncommitted_local_edit', retryable: true,
        });
        expect((muts[0] as { error: { message?: string } }).error?.message).toContain('nothing was admitted');
        expect('error' in muts[1]!).toBe(true);
        const afterRows = Number((await engine.executeRaw<{ c: number }>('SELECT COUNT(*)::int AS c FROM persistence_requests'))[0]!.c);
        // Dirty member A was refused pre-admission (never admitted to persistence_requests); B may hit deadline remainingWaitMs=0 and admit or refuse.
        expect(afterRows - beforeRows).toBeLessThanOrEqual(1);
        // Public put_pages probes dirty file before admission and resolves cleanly once committed during wait_ms.
        const commitBob = setTimeout(() => {
          git(root, 'add', '--', `${bobSlug}.md`);
          git(root, 'commit', '-q', '-m', 'commit bob during put_pages precheck');
        }, 80);
        try {
          const bobSnap2 = (await engine.readPageSnapshot(bobSlug, { sourceId: 'default' }))!;
          const batchRes = await submitPageBatch(ctx, {
            request_id: randomUUID(),
            wait_ms: 5000,
            pages: [{ slug: bobSlug, expected_revision: bobSnap2.revision, content: '---\ntype: person\ntitle: Bob Example\n---\n\nUpdated bob via put_pages.\n' }],
          });
          const pagesOut = batchRes.pages as Array<{ status?: string; error?: { code?: string } }>;
          // Committed during probe -> fast_import_head advanced revision -> expected_revision cleanly ends revision_conflict (NOT source_changed!).
          expect(pagesOut[0]?.error?.code).toBe('revision_conflict');
        } finally {
          clearTimeout(commitBob);
        }
      } finally {
        uncommittedPrecheckSeams.pollIntervalMs = undefined;
      }
    }, { setup, databaseUrl }), 120_000);
  });
}
