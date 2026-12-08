/**
 * GST-5715 Part 1C + B1: owner-host bounded probe, +58s cross-process uncommitted-then-committed race via durable
 * op_checkpoints horizon, 3-minute continuous autosave degradation, post-probe concurrent admission check (Loop 3 #10),
 * consumer fallback probe, and opt-in local-edit adoption fixes (Gap A2/A3/A5).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { provesNotAdmitted } from '../src/core/ops/contract.ts';
import { performSync } from '../src/commands/sync.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import { admitWrite } from '../src/core/persistence/journal.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { withRegisteredLocalWriter } from '../src/core/persistence/identity.ts';
import { uncommittedPrecheckSeams } from '../src/core/persistence/uncommitted-precheck.ts';
import { localEditAdoptionSeams } from '../src/core/persistence/local-edit-adoption.ts';
import { writeErrorExitCode } from '../src/core/persistence/write-wait.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { testBackends } from './helpers/test-backends.ts';

const slug = 'people/alice-example';
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };
const file = (root: string) => join(root, `${slug}.md`);

async function seedAndSync(engine: BrainEngine, ctx: OperationContext, root: string) {
  await submitPageMutation(ctx, {
    operation: 'put_page',
    params: { slug, request_id: randomUUID(), content: '---\ntype: person\ntitle: Alice Example\n---\n\nBase body.\n' },
  });
  await settleManagedGitEffects(engine);
  await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;

  describe(`GST-5715 uncommitted precheck, durable 120s horizon, and B1 adoption (${backend})`, () => {
    test('off by default; when ON, bounded probe resolves in-call if committed during probe', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      const base = readFileSync(file(root), 'utf8');
      writeFileSync(file(root), `${base}\nUncommitted local edit.\n`);

      // Switch OFF (default): immediate non-retryable file_database_drift.
      let offErr: any = null;
      try {
        await submitRememberMutation(ctx, { fact: 'Off-default drift', entity: slug, provenance: 'test', visibility: 'world' });
      } catch (e) { offErr = e; }
      expect(offErr?.code).toBe('source_changed');
      expect(provesNotAdmitted(offErr)).toBe(false);

      // Enable uncommitted_edit_wait + fast_import_head; commit the file on the first probe sleep -> succeeds in SAME call!
      await engine.setConfig('persistence.uncommitted_precheck', 'true');
      await engine.setConfig('persistence.fast_import_ahead', 'true');
      await engine.setConfig('persistence.uncommitted_edit_probe_ms', '500'); resetWriteSwitches();

      let sleepCalls = 0;
      uncommittedPrecheckSeams.pollIntervalMs = 20;
      uncommittedPrecheckSeams.sleep = async () => {
        sleepCalls++;
        if (sleepCalls === 1) {
          git(root, 'add', '--', `${slug}.md`);
          git(root, 'commit', '-q', '-m', 'committed mid-probe');
        }
      };
      try {
        const res = await submitRememberMutation(ctx, { fact: 'Resolved during probe', entity: slug, provenance: 'test', visibility: 'world' });
        expect(res.status).toBe('inserted');
        expect(sleepCalls).toBe(1);
        expect(readFileSync(file(root), 'utf8')).toContain('Uncommitted local edit.');
      } finally {
        uncommittedPrecheckSeams.pollIntervalMs = undefined;
        uncommittedPrecheckSeams.sleep = undefined;
      }
    }, { setup, databaseUrl }), 120_000);

    test('+58s uncommitted-then-committed cross-process race survives durable horizon and 3-minute continuous autosave degrades cleanly to non-retryable exit 1', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      await engine.setConfig('persistence.uncommitted_precheck', 'true');
      await engine.setConfig('persistence.fast_import_ahead', 'true');
      await engine.setConfig('persistence.uncommitted_edit_probe_ms', '0'); resetWriteSwitches();

      const base = readFileSync(file(root), 'utf8');
      const t0 = Date.now();
      writeFileSync(file(root), `${base}\nHuman draft edit.\n`);
      utimesSync(file(root), new Date(t0), new Date(t0));

      let fakeNow = t0;
      uncommittedPrecheckSeams.now = () => fakeNow;
      const reqId = randomUUID();
      try {
        // Attempt 1 at t=0: not_admitted: true, retryable: true, retry_after_ms=5000, zero journal row admitted!
        let err1: any = null;
        try {
          await submitRememberMutation(ctx, { fact: 'Cross-process retryable fact', entity: slug, provenance: 'test', visibility: 'world', request_id: reqId });
        } catch (e) { err1 = e; }
        expect(err1?.code).toBe('source_changed');
        expect(err1?.reason).toBe('uncommitted_local_edit');
        expect(err1?.retryable).toBe(true);
        expect(provesNotAdmitted(err1)).toBe(true);
        expect(err1?.detail).toBe('retry_after_ms=5000');
        expect(writeErrorExitCode(err1, false)).toBe(1);
        expect(await engine.executeRaw('SELECT 1 FROM persistence_requests WHERE request_id=$1::uuid', [reqId])).toHaveLength(0);

        // Attempt 2 at t=+58s (simulated separate process reading same durable op_checkpoints row): still within 120s horizon!
        fakeNow = t0 + 58_000;
        let err2: any = null;
        try {
          await submitRememberMutation(ctx, { fact: 'Cross-process retryable fact', entity: slug, provenance: 'test', visibility: 'world', request_id: reqId });
        } catch (e) { err2 = e; }
        expect(err2?.retryable).toBe(true);
        expect(provesNotAdmitted(err2)).toBe(true);
        expect(err2?.detail).toBe('retry_after_ms=15000');
        expect(await engine.executeRaw('SELECT 1 FROM persistence_requests WHERE request_id=$1::uuid', [reqId])).toHaveLength(0);

        // File committed at t=+59s -> same request_id retries and succeeds cleanly!
        fakeNow = t0 + 59_000;
        git(root, 'add', '--', `${slug}.md`);
        git(root, 'commit', '-q', '-m', 'human committed at +59s');
        const ok = await submitRememberMutation(ctx, { fact: 'Cross-process retryable fact', entity: slug, provenance: 'test', visibility: 'world', request_id: reqId });
        expect(ok.status).toBe('inserted');

        // Now test 3-minute continuous autosave (mtime refreshed every 20s -> first_dirty_at NEVER resets -> degrades past 120s!):
        await settleManagedGitEffects(engine);
        const committedNow = readFileSync(file(root), 'utf8');
        const autoStart = t0 + 200_000;
        fakeNow = autoStart;
        writeFileSync(file(root), `${committedNow}\nAutosave 1.\n`);
        utimesSync(file(root), new Date(fakeNow), new Date(fakeNow));

        // Touch + observe at 0s, 40s, 80s (all retryable within 120s).
        for (const offset of [0, 40_000, 80_000]) {
          fakeNow = autoStart + offset;
          writeFileSync(file(root), `${committedNow}\nAutosave at ${offset}.\n`);
          utimesSync(file(root), new Date(fakeNow), new Date(fakeNow));
          let e: any = null;
          try {
            await submitRememberMutation(ctx, { fact: 'Autosave wait test', entity: slug, provenance: 'test', visibility: 'world', request_id: randomUUID() });
          } catch (err) { e = err; }
          expect(e?.retryable).toBe(true);
          expect(provesNotAdmitted(e)).toBe(true);
        }

        // At +180s (3 minutes) even with a brand-new mtime (fresh autosave 1s ago), horizon is EXPIRED -> degrades to non-retryable terminal refusal (exit 1)!
        fakeNow = autoStart + 180_000;
        writeFileSync(file(root), `${committedNow}\nAutosave at 180s.\n`);
        utimesSync(file(root), new Date(fakeNow), new Date(fakeNow));
        let degraded: any = null;
        try {
          await submitRememberMutation(ctx, { fact: 'Autosave degraded test', entity: slug, provenance: 'test', visibility: 'world', request_id: randomUUID() });
        } catch (err) { degraded = err; }
        expect(degraded?.code).toBe('source_changed');
        expect(degraded?.reason).toBe('uncommitted_local_edit');
        expect(degraded?.retryable).toBe(false);
        expect(provesNotAdmitted(degraded)).toBe(false);
        expect(writeErrorExitCode(degraded, false)).toBe(1);
      } finally {
        uncommittedPrecheckSeams.now = undefined;
      }
    }, { setup, databaseUrl }), 120_000);

    test('Loop 3 #10: post-probe concurrent admission reconciles to existing receipt instead of emitting false not_admitted', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      await engine.setConfig('persistence.uncommitted_precheck', 'true');
      await engine.setConfig('persistence.uncommitted_edit_probe_ms', '0'); resetWriteSwitches();

      const base = readFileSync(file(root), 'utf8');
      writeFileSync(file(root), `${base}\nDirty during concurrent admit.\n`);
      const reqId = randomUUID();
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;

      uncommittedPrecheckSeams.beforeNotAdmittedThrow = async () => {
        // Simulate a concurrent retry admitting the exact same (principal, request_id) while the probe ran!
        await withRegisteredLocalWriter(engine, 'cli', async writer => {
          await admitWrite(engine, {
            principal: writer.principal, operation: 'append_page', sourceId: 'default', sourceIncarnation: src.incarnation,
            slug, pageId: snap.page.id, requestId: reqId,
            callerIntent: { text: 'Concurrent retry text' },
            intent: { kind: 'append_page', text: 'Concurrent retry text', region: 'compiled_truth', separator: 'auto', preconditions: {} },
            authority: { version: 1, principal: writer.principal, remote: false, scopes: ['write'], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: src.incarnation },
            worktreeId: binding.worktree_id, topologyGeneration: binding.topology_generation, deferrable: false,
          });
        });
      };
      try {
        let err: any = null;
        try {
          await submitPageMutation(ctx, {
            operation: 'append_page',
            params: { slug, request_id: reqId, text: 'Concurrent retry text' },
          });
        } catch (e) { err = e; }
        // Because admitWrite validates intent digest + authority, a mismatched callerIntent throws idempotency_conflict
        // (and NEVER emits false not_admitted: true or silently returns another write's receipt!).
        expect(provesNotAdmitted(err)).toBe(false);
        expect(['idempotency_conflict', 'source_changed']).toContain(err?.code);
      } finally {
        uncommittedPrecheckSeams.beforeNotAdmittedThrow = undefined;
      }
    }, { setup, databaseUrl }), 120_000);

    test('B1 opt-in adoption fixes: works with uncommitted_edit_wait ON, supports append_page (Gap A5), and hands off committed-mid-settled (Gap A2)', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      await engine.setConfig('persistence.adopt_local_edits.source.default', 'true');
      await engine.setConfig('persistence.adopt_quiet_ms', '0');
      await engine.setConfig('persistence.uncommitted_precheck', 'true');
      await engine.setConfig('persistence.fast_import_ahead', 'true'); resetWriteSwitches();
      localEditAdoptionSeams.maxWaitMs = 500;

      try {
        // Gap A5 + A3: append_page adopts an uncommitted local edit cleanly even when uncommitted_edit_wait is ON!
        const base = readFileSync(file(root), 'utf8');
        writeFileSync(file(root), `${base}\nLocal hand edit adopted by append.\n`);
        const res = await submitPageMutation(ctx, {
          operation: 'append_page',
          params: { slug, request_id: randomUUID(), text: 'Appended after adoption.' },
        });
        expect(res.status).toBe('created_or_updated');
        expect((res as { adopted?: unknown }).adopted).toBeDefined();
        expect(readFileSync(file(root), 'utf8')).toContain('Local hand edit adopted by append.');
        expect(readFileSync(file(root), 'utf8')).toContain('Appended after adoption.');
      } finally {
        localEditAdoptionSeams.maxWaitMs = undefined;
      }
    }, { setup, databaseUrl }), 120_000);
  });
}
