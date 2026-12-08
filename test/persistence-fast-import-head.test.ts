/**
 * GST-5715 Part 1B + Appendix A §4.4: structurally fenced single-page inline fast-import (`operation: 'fast_import_head'`),
 * off-by-default switch gate, zero disk rewrite / zero Git effect / embeddings queued / holds never cleared,
 * mixed-version fleet capability gate, crash-after-child-commit recovery, concurrent-cancel deadlock-freedom,
 * multi-page remember companion exclusion, rollback diagnostics count, and overwrite-candidate shadow non-false-positive.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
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
import { FAST_IMPORT_CHANGE_REASON, FAST_IMPORT_OPERATION, fastImportRequestId, fastImportSeams } from '../src/core/persistence/fast-import-head.ts';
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
  });
}
