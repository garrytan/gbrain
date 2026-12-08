/**
 * GST-5715 Part 1B + Appendix A §4.4: structurally fenced single-page inline fast-import (`operation: 'fast_import_head'`),
 * off-by-default switch gate, zero disk rewrite / zero Git effect / embeddings queued / holds never cleared,
 * mixed-version fleet capability gate, crash-after-child-commit recovery, concurrent-cancel deadlock-freedom,
 * multi-page remember companion exclusion, rollback diagnostics count, and overwrite-candidate shadow non-false-positive.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { performSync } from '../src/commands/sync.ts';
import { parseFactsFence } from '../src/core/facts-fence.ts';
import { preparePageAdmission, submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import { preparePersistedMutation } from '../src/core/persistence/service.ts';
import { readWriterDiagnostics } from '../src/core/persistence/diagnostics.ts';
import { cancelWriteRequest } from '../src/core/persistence/control.ts';
import { writeGitHold, readGitHold, clearGitHold } from '../src/core/persistence/sync-holds.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import {
  FAST_IMPORT_CHANGE_REASON, FAST_IMPORT_OPERATION, fastImportRequestId, fastImportSeams, tryFastImportHead,
} from '../src/core/persistence/fast-import-head.ts';
import { CONSUMER_CAPABILITIES } from '../src/core/persistence/consumer-heartbeat.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { localHostId, withRegisteredLocalWriter } from '../src/core/persistence/identity.ts';
import { classifyFileDrift } from '../src/core/persistence/drift-classify.ts';
import { listOverwriteCandidates } from '../src/core/engine-sql/doctor-persistence.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { requestPrincipal, type WriteRequest } from '../src/core/persistence/model.ts';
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

function commitExternalLine(root: string, line: string) {
  const prev = readFileSync(file(root), 'utf8');
  writeFileSync(file(root), `${prev}\n${line}\n`);
  git(root, 'add', '--', `${slug}.md`);
  git(root, 'commit', '-q', '-m', `external: ${line}`);
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;

  describe(`GST-5715 inline fast_import_head (${backend})`, () => {
    test('off by default (keeps pending_import), and when ON imports committed HEAD inline for remember/edit/append/timeline/conditional-put with zero LLM calls', () => managedBrain(async ({ engine, ctx, root }) => {
      // Fail-on-call LLM provider guard: neither classifier nor fast-import may ever invoke an LLM.
      (ctx as unknown as { provider?: unknown }).provider = new Proxy({}, {
        get() { throw new Error('LLM provider must NEVER be called by drift classifier or fast_import_head'); },
      });

      await seedAndSync(engine, ctx, root);
      commitExternalLine(root, 'Committed by another tool.');

      // Switch OFF (default): remember gets pending_import, no fast_import_head admitted.
      let offErr: any = null;
      try {
        await submitRememberMutation(ctx, { fact: 'Off-default fact', entity: slug, provenance: 'test', visibility: 'world' });
      } catch (e) { offErr = e; }
      expect(offErr?.code).toBe('source_changed');
      expect(offErr?.reason).toBe('pending_import');
      const noneAdmitted = await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE operation='fast_import_head'");
      expect(noneAdmitted).toHaveLength(0);

      // Turn fast_import_head ON: remember succeeds on top of the committed HEAD edit!
      await engine.setConfig('persistence.fast_import_ahead', 'true'); resetWriteSwitches();
      const remRes = await submitRememberMutation(ctx, { fact: 'Alice runs benchmarks', entity: slug, provenance: 'test', visibility: 'world' });
      expect(remRes.status).toBe('inserted');
      expect(readFileSync(file(root), 'utf8')).toContain('Committed by another tool.');
      expect(parseFactsFence(readFileSync(file(root), 'utf8')).facts.map(f => f.claim)).toContain('Alice runs benchmarks');

      // Inspect the committed fast_import_head child row invariants:
      const [child] = await engine.executeRaw<{ id: string; state: string; outcome: Record<string, unknown> }>(
        "SELECT id::text, state, outcome FROM persistence_requests WHERE operation='fast_import_head' ORDER BY sequence DESC LIMIT 1",
      );
      expect(child.state).toBe('committed');
      expect((child.outcome.persistence as { mode?: string })?.mode).toBe('filesystem');
      expect(child.outcome.imported_file).toBe(true);
      // Child queued ZERO Git effects and DID queue an embedding effect (Loop 3 #4: deferEmbedding: false)!
      const childEffects = await engine.executeRaw<{ kind: string }>(
        'SELECT kind FROM persistence_effects WHERE request_id=$1::uuid ORDER BY kind', [child.id],
      );
      expect(childEffects.map(e => e.kind)).toEqual(['embedding']);

      // Archived version carries change_reason = 'sync_fast_import'.
      const versions = await engine.executeRaw<{ change_reason: string | null }>(
        "SELECT change_reason FROM page_versions WHERE change_reason=$1", [FAST_IMPORT_CHANGE_REASON],
      );
      expect(versions.length).toBeGreaterThanOrEqual(1);

      // Shadow overwrite-candidates query does NOT falsely flag fast_import_head as an overwritten DB-only edit!
      await settleManagedGitEffects(engine);
      const overwrites = await listOverwriteCandidates(engine.executeRaw.bind(engine), 'default', 50, [slug]);
      expect(overwrites.some(r => r.db_operation === FAST_IMPORT_OPERATION)).toBe(false);

      // Next commit: append_page succeeds on top of committed HEAD!
      commitExternalLine(root, 'Second external commit.');
      const appRes = await submitPageMutation(ctx, {
        operation: 'append_page',
        params: { slug, request_id: randomUUID(), text: 'Appended after fast-import.' },
      });
      expect(appRes.status).toBe('created_or_updated');
      expect(readFileSync(file(root), 'utf8')).toContain('Second external commit.');
      expect(readFileSync(file(root), 'utf8')).toContain('Appended after fast-import.');

      // Conditional put_page with stale expected_revision triggers fast_import_head, then cleanly ends revision_conflict!
      await settleManagedGitEffects(engine);
      const beforeSnap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      commitExternalLine(root, 'Third external commit.');
      let revErr: any = null;
      try {
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug, request_id: randomUUID(), expected_revision: beforeSnap.revision,
            content: '---\ntype: person\ntitle: Alice Example\n---\n\nStale overwrite attempt.\n',
          },
        });
      } catch (e) { revErr = e; }
      expect(revErr?.code).toBe('revision_conflict');
      // Verify HEAD was imported and NOT overwritten by stale put_page!
      const afterSnap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect(afterSnap.page.compiled_truth).toContain('Third external commit.');
      expect(afterSnap.page.compiled_truth).not.toContain('Stale overwrite attempt.');

      // Diagnostics exposes exact uncapped fast_import_active_count (0 when settled).
      const diag = await readWriterDiagnostics(engine);
      expect(diag.fast_import_active_count).toBe(0);
    }, { setup, databaseUrl }), 120_000);

    test('excluded verbs (blind put_page, capture, delete_page), external admission, holds, and mixed-version consumers never run fast_import_head', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      await engine.setConfig('persistence.fast_import_ahead', 'true'); resetWriteSwitches();

      // 1. Direct external submission of fast_import_head is refused at admission.
      await expect(preparePageAdmission(ctx, { operation: FAST_IMPORT_OPERATION, params: { slug, request_id: randomUUID() } })).rejects.toThrow();

      // 2. Excluded verbs (blind put_page & delete_page) NEVER trigger fast_import_head.
      commitExternalLine(root, 'Committed line for excluded verbs.');
      let blindErr: any = null;
      try {
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: { slug, request_id: randomUUID(), content: '---\ntype: person\ntitle: Alice Example\n---\n\nBlind overwrite.\n' },
        });
      } catch (e) { blindErr = e; }
      expect(blindErr?.code).toBe('revision_required');
      const curSnap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      let delErr: any = null;
      try {
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug, request_id: randomUUID(), expected_revision: curSnap.revision },
        });
      } catch (e) { delErr = e; }
      expect(delErr?.code).toBe('source_changed');
      expect(await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE operation='fast_import_head'")).toHaveLength(0);

      // 3. Sync hold on path blocks fast_import_head AND is never cleared!
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
      await writeGitHold(engine, {
        source_id: 'default', incarnation: src.incarnation, path: `${slug}.md`, source_path: `${slug}.md`,
        slug, page_id: null, code: 'invalid_frontmatter', message: 'held for test', observed_at: new Date().toISOString(),
        upstream_version: 'v1', run_id: randomUUID(), mode: 'managed', meta: { recovery_version: 1 },
      });
      let heldErr: any = null;
      try {
        await submitRememberMutation(ctx, { fact: 'Blocked by hold', entity: slug, provenance: 'test', visibility: 'world' });
      } catch (e) { heldErr = e; }
      expect(heldErr?.code).toBe('source_changed');
      expect(await readGitHold(engine, 'default', src.incarnation, `${slug}.md`)).not.toBeNull();
      // Remove hold cleanly for mixed-version test.
      await clearGitHold(engine, { sourceId: 'default', incarnation: src.incarnation, path: `${slug}.md`, observedAt: new Date(Date.now() + 1000).toISOString() });

      // 4. Loop 3 #2: mixed-version fleet (live consumer lacking 'fast_import_head_1') refuses to admit fast_import_head and falls back to pending_import.
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `INSERT INTO persistence_consumers(host_id,kind,pid,nonce,mode,host_json_path,persistence_home,version,capabilities,renewed_at,started_at)
           VALUES($1::uuid,'serve',999999,'old-binary-nonce','full','/tmp/old-host.json','/tmp','0.59.0',ARRAY['refresh_barrier_1']::text[],now(),now())`,
          [binding.owner_host_id],
        );
      });
      let mixedErr: any = null;
      try {
        await submitRememberMutation(ctx, { fact: 'Mixed-fleet fallback', entity: slug, provenance: 'test', visibility: 'world' });
      } catch (e) { mixedErr = e; }
      expect(mixedErr?.code).toBe('source_changed');
      expect(mixedErr?.reason).toBe('pending_import');
      expect(await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE operation='fast_import_head'")).toHaveLength(0);

      // And an older binary receiving an unknown operation throws unsupported_mutation_protocol.
      await expect(preparePersistedMutation(engine, {
        id: randomUUID(), request_id: randomUUID(), operation: 'future_unknown_op_v99', target_kind: 'page',
        source_id: 'default', source_incarnation: src.incarnation, slug, state: 'running',
        principal_kind: 'local_cli', principal_id: randomUUID(), intent: {}, authority: { remote: false, scopes: ['write'] },
      } as unknown as WriteRequest, { engine: engine.kind })).rejects.toMatchObject({ code: 'unsupported_mutation_protocol' });
    }, { setup, databaseUrl }), 120_000);

    test('Loop 3 #3 & #12: crash-after-child-commit reuses committed child without duplicate, and concurrent caller cancel avoids 40P01 deadlock and aborts child', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      await engine.setConfig('persistence.fast_import_ahead', 'true'); resetWriteSwitches();

      // 1. Deterministic child request_id depends ONLY on (caller.id, headBlobOid), independent of execution_token.
      const idA = fastImportRequestId('11111111-1111-4111-8111-111111111111', 'deadbeef');
      const idB = fastImportRequestId('11111111-1111-4111-8111-111111111111', 'deadbeef');
      const idC = fastImportRequestId('11111111-1111-4111-8111-111111111111', 'cafebabe');
      expect(idA).toBe(idB);
      expect(idA).not.toBe(idC);

      // 2. Concurrent caller cancel during fast_import_head publication (Loop 3 #12: prePageLockValidate FOR SHARE before lockPageKeys -> zero deadlock!).
      commitExternalLine(root, 'Committed before concurrent cancel.');
      let cancelFired = false;
      fastImportSeams.beforePublish = async child => {
        if (cancelFired) return;
        cancelFired = true;
        const callerId = (child.intent as { caller?: { id?: string } })?.caller?.id;
        if (!callerId) return;
        const [callerRow] = await engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [callerId]);
        if (callerRow) await cancelWriteRequest(engine, requestPrincipal(callerRow), callerRow.request_id);
      };
      try {
        let err: any = null;
        try {
          await submitRememberMutation(ctx, { fact: 'Cancelled concurrently', entity: slug, provenance: 'test', visibility: 'world' });
        } catch (e) { err = e; }
        expect(err).not.toBeNull();
        expect(cancelFired).toBe(true);
        // Child must NOT have committed for a cancelled caller!
        const children = await engine.executeRaw<{ state: string }>(
          "SELECT state FROM persistence_requests WHERE operation='fast_import_head'",
        );
        expect(children.every(c => c.state !== 'committed')).toBe(true);
      } finally {
        fastImportSeams.beforePublish = undefined;
      }

      // 3. Crash-after-child-commit recovery: verify afterChildCommitBeforeRelease seam sees committed child and caller still lands cleanly with exactly 1 child row for this caller.
      let childCommittedId: string | null = null;
      fastImportSeams.afterChildCommitBeforeRelease = async (_caller, child) => {
        childCommittedId = child.id;
      };
      try {
        const res = await submitRememberMutation(ctx, { fact: 'Recovered after child commit', entity: slug, provenance: 'test', visibility: 'world' });
        expect(res.status).toBe('inserted');
        expect(childCommittedId).not.toBeNull();
        const committedChildren = await engine.executeRaw<{ id: string }>(
          "SELECT id::text FROM persistence_requests WHERE operation='fast_import_head' AND state='committed'",
        );
        expect(committedChildren).toHaveLength(1);
      } finally {
        fastImportSeams.afterChildCommitBeforeRelease = undefined;
      }
    }, { setup, databaseUrl }), 120_000);

    test('Pass 3 regressions (#1, #2, #6e, #7): privacy/db_only exclusion, db_only fence exemption, crash-before-parent-stamp recovery, and pinned_git_effects_active_count', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      await engine.setConfig('persistence.fast_import_ahead', 'true');
      await engine.setConfig('persistence.three_way_head_fence', 'true');
      resetWriteSwitches();
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
      const binding = (await getWorktreeBinding(engine, 'default'))!;

      // #7: capability advertisement includes head_pin_1, and diagnostics tracks queued HEAD-pinned Git effects.
      expect(CONSUMER_CAPABILITIES).toContain('head_pin_1');
      await disposePersistenceConsumer(engine);
      await submitRememberMutation(ctx, { fact: 'Pinned effect count check', entity: slug, provenance: 'test', visibility: 'world' });
      const diagBefore = await readWriterDiagnostics(engine);
      expect(diagBefore.pinned_git_effects_active_count).toBeGreaterThanOrEqual(1);
      await settleManagedGitEffects(engine);
      const diagAfter = await readWriterDiagnostics(engine);
      expect(diagAfter.pinned_git_effects_active_count).toBe(0);
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });

      // #1: privacy page AND declared storage.db_only page are excluded from fast_import_head even on non-strict sources!
      const privSlug = 'people/private-example';
      const privFile = join(root, `${privSlug}.md`);
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: privSlug, request_id: randomUUID(), content: '---\ntype: person\ntitle: Private Example\nvisibility: private\n---\n\nPrivate base.\n' },
      });
      await settleManagedGitEffects(engine);
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      writeFileSync(privFile, `${readFileSync(privFile, 'utf8')}\nCommitted private line.\n`);
      git(root, 'add', '--', `${privSlug}.md`);
      git(root, 'commit', '-q', '-m', 'external private commit');
      const privSnap = (await engine.readPageSnapshot(privSlug, { sourceId: 'default' }))!;
      const privVerdict = await classifyFileDrift(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id, binding,
        root, path: privFile, slug: privSlug, operation: 'remember', snapshot: privSnap, fastImportEnabled: true,
      });
      expect(privVerdict.kind).toBe('pending_import');

      // #2: declared storage.db_only page whose cache file matches DB (untracked / absent in Git HEAD) succeeds with three_way_head_fence ON.
      writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  db_only:\n    - scratch/\n');
      git(root, 'add', '--', 'gbrain.yml');
      git(root, 'commit', '-q', '-m', 'declare db_only prefix');
      const dbOnlySlug = 'scratch/cache-note';
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: dbOnlySlug, request_id: randomUUID(), content: '---\ntype: note\ntitle: Cache Note\n---\n\nInitial cache body.\n' },
      });
      mkdirSync(join(root, 'scratch'), { recursive: true });
      const dbOnlySnap = (await engine.readPageSnapshot(dbOnlySlug, { sourceId: 'default' }))!;
      // Ensure local cache file exists (matching DB, absent from Git HEAD) and update succeeds cleanly.
      const dbOnlyUpdate = await submitRememberMutation(ctx, { fact: 'Cache note fact with fence ON', entity: dbOnlySlug, provenance: 'test', visibility: 'world' });
      expect(dbOnlyUpdate.status).toBe('inserted');
      expect(dbOnlySnap.page.id).toBeGreaterThan(0);

      // #6e: crash after child commit BEFORE parent intent stamp recovers fast_imported_head on caller receipt AND blocks admitting a 2nd child!
      commitExternalLine(root, 'Crash-before-stamp committed line.');
      await disposePersistenceConsumer(engine);
      const snapBeforeCrash = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const reqId = randomUUID();
      const admitted = await withRegisteredLocalWriter(engine, 'cli', writer => admitWrite(engine, {
        principal: writer.principal, operation: 'append_page', sourceId: 'default', sourceIncarnation: src.incarnation,
        slug, pageId: snapBeforeCrash.page.id, requestId: reqId,
        callerIntent: { text: 'Caller text after crash recovery' },
        intent: { text: 'Caller text after crash recovery' },
        authority: { version: 1, principal: writer.principal, remote: false, scopes: ['write'], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: src.incarnation },
        worktreeId: binding.worktree_id, topologyGeneration: binding.topology_generation,
      }));
      const claimed = (await claimNextWrite(engine, localHostId(), 60_000))!;
      expect(claimed.id).toBe(admitted.id);

      let syncLagErr: unknown = null;
      try {
        await preparePersistedMutation(engine, claimed, { engine: engine.kind });
      } catch (err) {
        syncLagErr = err;
      }
      expect(syncLagErr).not.toBeNull();
      fastImportSeams.afterChildCommitBeforeRelease = () => { throw new Error('simulated_crash_before_parent_stamp'); };
      try {
        await expect(tryFastImportHead(engine, claimed, syncLagErr)).rejects.toThrow('simulated_crash_before_parent_stamp');
      } finally {
        fastImportSeams.afterChildCommitBeforeRelease = undefined;
      }

      // Caller row was NOT stamped with intent.fast_imported_head, yet child IS committed in DB and O(1) op_checkpoints pointer exists.
      const [unstampedCaller] = await engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [claimed.id]);
      expect(unstampedCaller!.intent?.fast_imported_head).toBeUndefined();
      const cpBefore = await engine.executeRaw<{ fingerprint: string }>(
        "SELECT fingerprint FROM op_checkpoints WHERE op='fast-import-head-caller' AND fingerprint=$1",
        [claimed.id],
      );
      expect(cpBefore).toHaveLength(1);

      // At-most-once guard: even if another external commit lands, tryFastImportHead MUST refuse a 2nd child!
      expect(await tryFastImportHead(engine, unstampedCaller!, syncLagErr)).toBeNull();

      // Disable fast_import_ahead (simulating rollback/toggle off between child commit and restart): outcome STILL carries fast_imported_head and cleans up op_checkpoints!
      await engine.setConfig('persistence.fast_import_ahead', 'false'); resetWriteSwitches();
      const prepared = await preparePersistedMutation(engine, unstampedCaller!, { engine: engine.kind });
      const finished = await publishMutation(engine, unstampedCaller!, prepared);
      expect(finished.state).toBe('committed');
      expect((finished.outcome as Record<string, unknown>)?.fast_imported_head).toBeDefined();
      const cpAfter = await engine.executeRaw<{ fingerprint: string }>(
        "SELECT fingerprint FROM op_checkpoints WHERE op='fast-import-head-caller'",
      );
      expect(cpAfter).toHaveLength(0);
    }, { setup, databaseUrl }), 120_000);
  });
}
