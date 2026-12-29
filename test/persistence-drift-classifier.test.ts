/**
 * GST-5715 Part 1A + Appendix A §4.4: three-way (DB, HEAD, disk) matched-file fence, GitHeadPin async effect guard,
 * precedence-ordered drift classifier, conversion/CRLF/unsafe-git screens, unexported DB mutation checks,
 * sync path eligibility, !raw_sql arm, and zero-LLM-call guarantee.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import { preparePageMutation } from '../src/core/persistence/page-prepare.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId, withRegisteredLocalWriter } from '../src/core/persistence/identity.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import {
  BOUNDED_FILE_READ_ERRORS, assertNewFileHeadFence, checkMatchedFileHeadFence, classifyFileDrift,
  hasUnexportedDbMutation, inspectGitPathAsync, isHardSafetyDivergence, refreshExpectedHeadPinUnderLock,
  stackedEditDropsProse,
} from '../src/core/persistence/drift-classify.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { __setAsyncCheckAttrSourceForTests, checkAttrs } from '../src/core/persistence/pending-import.ts';
import { commitGitTargets } from '../src/core/persistence/effect-git.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { performSync } from '../src/commands/sync.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { durableGitRepo, git, gitAsync } from './helpers/git-publication.ts';
import { testBackends } from './helpers/test-backends.ts';

const slug = 'people/alice-example';
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };
const file = (root: string) => join(root, `${slug}.md`);

async function seedAndSync(engine: BrainEngine, ctx: OperationContext, root: string) {
  await submitPageMutation(ctx, {
    operation: 'put_page',
    params: { slug, request_id: randomUUID(), content: '---\ntype: person\ntitle: Alice Example\n---\n\nOriginal line.\n' },
  });
  await settleManagedGitEffects(engine);
  await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;

  describe(`GST-5715 drift classifier & three-way head fence (${backend})`, () => {
    test('stale worktree revert (DB=A, HEAD=A+B, disk=A) fails closed when three_way_head_fence is ON and succeeds only when OFF', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      const bytesA = readFileSync(file(root), 'utf8');
      // External commit advances HEAD to A+B, then working tree reverts to A (disk === DB !== HEAD).
      writeFileSync(file(root), `${bytesA}\nExternal committed note B.\n`);
      git(root, 'add', '--', `${slug}.md`);
      git(root, 'commit', '-q', '-m', 'external B');
      writeFileSync(file(root), bytesA);

      await engine.setConfig('persistence.three_way_head_fence', 'true'); resetWriteSwitches();
      let err: any = null;
      try {
        await submitRememberMutation(ctx, { fact: 'Alice works on compilers', entity: slug, provenance: 'test', visibility: 'world' });
      } catch (e) { err = e; }
      expect(err?.code).toBe('source_changed');

      // Turn switch OFF -> legacy matched-file path still functions when switch is disabled.
      await engine.setConfig('persistence.three_way_head_fence', 'false'); resetWriteSwitches();
      const res = await submitRememberMutation(ctx, { fact: 'Alice works on compilers', entity: slug, provenance: 'test', visibility: 'world' });
      expect(res.status).toBe('inserted');
    }, { setup, databaseUrl }), 120_000);

    test('back-to-back writes with Git effect paused succeed via open Git effect head_pin, and external HEAD move parks effect immediately as git_target_changed', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      await engine.setConfig('persistence.three_way_head_fence', 'true'); resetWriteSwitches();

      // Pause async Git effect runner (submit directly; managedBrain does not flush Git effects unless settleManagedGitEffects runs).
      // First write queues Git effect carrying head_pin = HEAD(seed).
      const r1 = await submitRememberMutation(ctx, { fact: 'Alice likes Rust', entity: slug, provenance: 'test', visibility: 'world' });
      expect(r1.status).toBe('inserted');
      // Second write immediately (<100ms) while first Git effect is still queued: matched-file fence sees open head_pin matching live HEAD -> SUCCEEDS!
      const r2 = await submitRememberMutation(ctx, { fact: 'Alice likes Go', entity: slug, provenance: 'test', visibility: 'world' });
      expect(r2.status).toBe('inserted');

      // Now simulate an external commit moving HEAD BEFORE the queued Git effects run!
      const savedDisk = readFileSync(file(root), 'utf8');
      git(root, 'checkout', 'HEAD', '--', `${slug}.md`);
      const headBytes = readFileSync(file(root), 'utf8');
      writeFileSync(file(root), `${headBytes}\nUnrelated external commit.\n`);
      git(root, 'add', '--', `${slug}.md`);
      git(root, 'commit', '-q', '-m', 'external move between DB commit and async git effect');
      writeFileSync(file(root), savedDisk);

      // Running effects must detect head_pin mismatch and park IMMEDIATELY as git_target_changed (never clobbering HEAD!).
      await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
      const effects = await engine.executeRaw<{ state: string; error_code: string | null; data: Record<string, unknown> }>(
        "SELECT state, error_code, data FROM persistence_effects WHERE kind='git' ORDER BY id ASC",
      );
      expect(effects.some(e => e.state === 'failed' || e.error_code === 'git_target_changed' || Array.isArray((e.data as { parked?: unknown[] })?.parked))).toBe(true);
      expect(effects.some(e => Array.isArray((e.data as { parked?: unknown[] })?.parked))).toBe(true);
      // Confirm HEAD still carries the external commit (was NOT overwritten).
      const headNow = git(root, 'show', `HEAD:${slug}.md`);
      expect(headNow).toContain('Unrelated external commit.');
    }, { setup, databaseUrl }), 120_000);

    test('Loop 3 #8a/#8c: committed .gitattributes filter, CRLF, symlink, mode mismatch, staged-only diff, and prose-dropping stacked edit all fail closed', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;

      // 1. Committed .gitattributes filter (even if working tree .gitattributes is later deleted!) -> conversion_or_crlf -> never sync_lag_file_ahead.
      writeFileSync(join(root, '.gitattributes'), '*.md filter=customclean\n');
      git(root, 'add', '.gitattributes');
      git(root, 'commit', '-q', '-m', 'add filter attr');
      unlinkSync(join(root, '.gitattributes'));
      const attrInspect = await inspectGitPathAsync(root, `${slug}.md`, readFileSync(file(root)), false);
      expect(attrInspect.kind).toBe('conversion_or_crlf');
      // Restore clean commit without .gitattributes for subsequent sub-checks.
      git(root, 'add', '-u', '.gitattributes');
      git(root, 'commit', '-q', '-m', 'remove filter attr');

      // 2. Mode mismatch (chmod +x without committing) -> unsafe_git_state -> true_divergence.
      chmodSync(file(root), 0o755);
      const modeInspect = await inspectGitPathAsync(root, `${slug}.md`, readFileSync(file(root)), true);
      expect(modeInspect.kind).toBe('unsafe_git_state');
      chmodSync(file(root), 0o644);

      // 3. Staged-only diff (index != HEAD && index != disk) -> unsafe_git_state.
      const orig = readFileSync(file(root), 'utf8');
      writeFileSync(file(root), `${orig}\nStaged version.\n`);
      git(root, 'add', '--', `${slug}.md`);
      writeFileSync(file(root), `${orig}\nDifferent working tree version.\n`);
      const stagedInspect = await inspectGitPathAsync(root, `${slug}.md`, readFileSync(file(root)), false);
      expect(stagedInspect.kind).toBe('unsafe_git_state');
      git(root, 'reset', '-q', 'HEAD', '--', `${slug}.md`);

      // 4. Stacked dirty edit that drops ordinary prose from HEAD -> true_divergence (Loop 3 #8c).
      writeFileSync(file(root), `${orig}\nCommitted paragraph A.\n`);
      git(root, 'add', '--', `${slug}.md`);
      git(root, 'commit', '-q', '-m', 'commit paragraph A');
      writeFileSync(file(root), orig.replace('Original line.', 'Original line.') + '\nReplaced without paragraph A.\n');
      expect(stackedEditDropsProse(`${orig}\nCommitted paragraph A.\n`, readFileSync(file(root), 'utf8'))).toBe(true);
      const stackedVerdict = await classifyFileDrift(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id, binding,
        root, path: file(root), slug, operation: 'remember', snapshot: snap, fastImportEnabled: true,
      });
      expect(stackedVerdict.kind).toBe('true_divergence');

      // 5. Symlink target -> true_divergence (never follows symlink).
      const targetOut = join(root, 'other.md');
      writeFileSync(targetOut, orig);
      unlinkSync(file(root));
      symlinkSync(targetOut, file(root));
      const symVerdict = await classifyFileDrift(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id, binding,
        root, path: file(root), slug, operation: 'remember', snapshot: snap, fastImportEnabled: true,
      });
      expect(symVerdict.kind).toBe('true_divergence');
    }, { setup, databaseUrl }), 120_000);

    test('Loop 3 #6/#7: sync.exclude blocks fast-import, failed withdrawal-mirror & malformed V2 git effect block as unexported DB mutation, queued non-running request does not', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;

      // Advance HEAD cleanly.
      const orig = readFileSync(file(root), 'utf8');
      writeFileSync(file(root), `${orig}\nClean committed edit.\n`);
      git(root, 'add', '--', `${slug}.md`);
      git(root, 'commit', '-q', '-m', 'clean edit');

      // First verify baseline classifies as sync_lag_file_ahead with fastImportEnabled: true.
      const base = await classifyFileDrift(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id, binding,
        root, path: file(root), slug, operation: 'remember', snapshot: snap, fastImportEnabled: true,
      });
      expect(base.kind).toBe('sync_lag_file_ahead');

      // Loop 3 #6: excluding the path via sync.exclude demotes sync_lag_file_ahead to pending_import.
      await engine.setConfig('sync.exclude', 'people/**');
      const excl = await classifyFileDrift(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id, binding,
        root, path: file(root), slug, operation: 'remember', snapshot: snap, fastImportEnabled: true,
      });
      expect(excl.kind).toBe('pending_import');
      await engine.setConfig('sync.exclude', '');

      // Loop 3 #7: failed withdrawal-mirror with recovery IS NULL blocks hasUnexportedDbMutation!
      const fakeReqId = randomUUID();
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `INSERT INTO persistence_requests(id,request_id,principal_kind,principal_id,operation,source_id,source_incarnation,slug,worktree_id,state,digest,intent,intent_bytes,terminal_reservation,authority)
           VALUES($1::uuid,$2::uuid,'local_cli',$3,'forget','default',$4::uuid,$5,$6::uuid,'committed','d','{}'::jsonb,2,0,'{"remote":false}'::jsonb)`,
          [fakeReqId, randomUUID(), randomUUID(), src.incarnation, slug, binding.worktree_id],
        );
        await tx.insertPublicationEffects({
          requestId: fakeReqId, revision: snap.revision, sourceId: 'default', sourceIncarnation: src.incarnation,
          worktreeId: binding.worktree_id, effects: [{ kind: 'withdrawal-mirror', data: { targets: [{ slug }] } }],
        });
        await tx.executeRaw(
          `UPDATE persistence_effects SET state='failed', recovery=NULL WHERE request_id=$1::uuid AND kind='withdrawal-mirror'`,
          [fakeReqId],
        );
      });
      expect(await hasUnexportedDbMutation(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id,
        slug, pageId: snap.page.id, sourcePath: snap.page.source_path!,
      })).toBe(true);

      // Clear withdrawal-mirror, verify malformed V2 git effect blocks fail-closed, and queued non-running request does NOT block!
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw('DELETE FROM persistence_effects WHERE request_id=$1::uuid', [fakeReqId]);
        await tx.insertPublicationEffects({
          requestId: fakeReqId, revision: snap.revision, sourceId: 'default', sourceIncarnation: src.incarnation,
          worktreeId: binding.worktree_id, effects: [{ kind: 'git', data: { version: 2, targets: 'malformed' } }],
        });
      });
      expect(await hasUnexportedDbMutation(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id,
        slug, pageId: snap.page.id, sourcePath: snap.page.source_path!,
      })).toBe(true);

      // Delete the malformed git effect and add a plain queued request: queued (non-running, non-recovering) must NOT block!
      const queuedReqId = randomUUID();
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw('DELETE FROM persistence_effects WHERE request_id=$1::uuid', [fakeReqId]);
        await tx.executeRaw(
          `INSERT INTO persistence_requests(id,request_id,principal_kind,principal_id,operation,source_id,source_incarnation,slug,worktree_id,state,digest,intent,intent_bytes,terminal_reservation,authority)
           VALUES($1::uuid,$2::uuid,'local_cli',$3,'remember','default',$4::uuid,$5,$6::uuid,'queued','d','{}'::jsonb,2,0,'{"remote":false}'::jsonb)`,
          [queuedReqId, randomUUID(), randomUUID(), src.incarnation, slug, binding.worktree_id],
        );
      });
      expect(await hasUnexportedDbMutation(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id,
        slug, pageId: snap.page.id, sourcePath: snap.page.source_path!,
      })).toBe(false);
    }, { setup, databaseUrl }), 120_000);

    test('non-hard-safety true_divergence (e.g. * text=auto conversion_or_crlf) falls through to legacy #6693 pending_import and #8109 frontmatter splice', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      writeFileSync(join(root, '.gitattributes'), '* text=auto\n');
      git(root, 'add', '.gitattributes');
      git(root, 'commit', '-q', '-m', 'enable text=auto');
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });

      await engine.setConfig('persistence.fast_import_ahead', 'true');
      await engine.setConfig('persistence.uncommitted_precheck', 'true');
      resetWriteSwitches();

      // 1. Frontmatter-only edit on * text=auto still splices via #8109 when classifier returns unclassified_fallback.
      const beforeFm = readFileSync(file(root), 'utf8');
      writeFileSync(file(root), beforeFm.replace('title: Alice Example\n', 'title: Alice Example\ncustom_note: preserved\n'));
      const spliced = await submitRememberMutation(ctx, { fact: 'Alice writes Go', entity: slug, provenance: 'test', visibility: 'world' });
      expect(spliced.status).toBe('inserted');
      expect(readFileSync(file(root), 'utf8')).toContain('custom_note: preserved');
      await settleManagedGitEffects(engine);
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });

      // 2. Committed external edit on * text=auto falls through cleanly to legacy #6693 pending_import (NOT plain file_database_drift).
      const beforeExt = readFileSync(file(root), 'utf8');
      writeFileSync(file(root), `${beforeExt}\nExternal committed text-auto edit.\n`);
      git(root, 'add', '--', `${slug}.md`);
      git(root, 'commit', '-q', '-m', 'external edit under text=auto');
      let err: any = null;
      try {
        await submitRememberMutation(ctx, { fact: 'Alice writes Zig', entity: slug, provenance: 'test', visibility: 'world' });
      } catch (e) { err = e; }
      expect(err?.code).toBe('source_changed');
      expect(String(err?.message ?? '')).toContain('has not imported yet');
    }, { setup, databaseUrl }), 120_000);

    test('back-to-back write whose prior Git effect commits between write 2 prepare and publish refreshes expectedHeadPin without parking', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      await engine.setConfig('persistence.three_way_head_fence', 'true'); resetWriteSwitches();

      // Write 1 commits DB + writes disk (B1) and leaves Git effect E1 pending (HEAD is still B0).
      const r1 = await submitRememberMutation(ctx, { fact: 'First back-to-back fact', entity: slug, provenance: 'test', visibility: 'world' });
      expect(r1.status).toBe('inserted');

      // Stop background consumer so this test deterministically interleaves prepare -> E1 -> publish.
      await disposePersistenceConsumer(engine);
      // Admit + claim + prepare Write 2 BEFORE E1 runs -> Write 2 pins expectedHeadPin = blob(B0) from open E1.
      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
      const reqId2 = randomUUID();
      const nextContent = `${readFileSync(file(root), 'utf8')}\nSecond back-to-back line.\n`;
      const admitted = await withRegisteredLocalWriter(engine, 'cli', async writer => admitWrite(engine, {
        principal: writer.principal,
        operation: 'put_page',
        sourceId: 'default',
        sourceIncarnation: src.incarnation,
        slug,
        pageId: snap.page.id,
        requestId: reqId2,
        callerIntent: { slug, content: nextContent, expected_revision: snap.revision },
        intent: { slug, content: nextContent, expected_revision: snap.revision },
        authority: { version: 1, principal: writer.principal, remote: false, scopes: ['write'], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: src.incarnation },
        worktreeId: binding.worktree_id,
        topologyGeneration: binding.topology_generation,
        deferrable: false,
      }));
      const claimed = await claimNextWrite(engine, localHostId(), 60_000);
      expect(claimed?.id).toBe(admitted.id);
      const prepared2 = await preparePageMutation(engine, claimed!, ctx.config);
      expect(prepared2.file?.expectedHeadPin).toBeDefined();
      const pinBeforeEffect = prepared2.file!.expectedHeadPin!.head_blob_before;

      // Now E1 runs and commits B1 to HEAD BEFORE Write 2 publishes!
      await settleManagedGitEffects(engine);
      const headAfterE1 = git(root, 'show', `HEAD:${slug}.md`);
      expect(headAfterE1).toContain('First back-to-back fact');

      // Publish Write 2: coordinator refreshes expectedHeadPin under worktree lock to blob(B1) and commits cleanly!
      const published2 = await publishMutation(engine, claimed!, prepared2, localHostId());
      expect(published2.state).toBe('committed');
      expect(prepared2.file!.expectedHeadPin!.head_blob_before).not.toBe(pinBeforeEffect);

      // Run effects for Write 2 -> commits B2 cleanly with ZERO parked Git effects!
      await settleManagedGitEffects(engine);
      const parked = await engine.executeRaw<{ id: string; state: string; error_code: string | null }>(
        "SELECT id::text AS id, state, error_code FROM persistence_effects WHERE kind='git' AND (state='failed' OR error_code='git_target_changed')",
      );
      expect(parked).toHaveLength(0);
      const headAfterE2 = git(root, 'show', `HEAD:${slug}.md`);
      expect(headAfterE2).toContain('First back-to-back fact');
      expect(headAfterE2).toContain('Second back-to-back line.');
    }, { setup, databaseUrl }), 120_000);

    test('outside-voice #2/#4/#7/#9 & p2#1: brand-new page pins absent HEAD for immediate follow-up, strict source enforces fence, foreign HEAD move refuses publishMutation, DB-only drift at last_commit is not pending_import, and Git <2.40 checkAttrs fallback works', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      await engine.setConfig('persistence.three_way_head_fence', 'true');
      await engine.setConfig('persistence.fast_import_ahead', 'true');
      resetWriteSwitches();

      // 1. outside-voice#4: Brand-new page creation records absent head_pin so immediate follow-up write BEFORE creation's Git effect commits succeeds!
      const freshSlug = 'people/bob-example';
      const created = await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug: freshSlug, request_id: randomUUID(), content: '---\ntype: person\ntitle: Bob Example\n---\n\nHello Bob.\n' },
      });
      expect(created.status).toBe('created_or_updated');
      const followUp = await submitRememberMutation(ctx, { fact: 'Bob writes TypeScript', entity: freshSlug, provenance: 'test', visibility: 'world' });
      expect(followUp.status).toBe('inserted');
      await settleManagedGitEffects(engine);
      expect(git(root, 'show', `HEAD:${freshSlug}.md`)).toContain('Bob writes TypeScript');

      // 2. outside-voice#9: Git < 2.40 checkAttrs --cached scratch-index fallback reads committed .gitattributes cleanly.
      writeFileSync(join(root, '.gitattributes'), '*.md text=auto\n');
      git(root, 'add', '.gitattributes');
      git(root, 'commit', '-q', '-m', 'add attr for legacy fallback');
      const headForAttr = git(root, 'rev-parse', 'HEAD').trim();
      const restoreAttrSeam = __setAsyncCheckAttrSourceForTests(false);
      try {
        const legacyAttrs = await checkAttrs(root, `${slug}.md`, headForAttr);
        expect(legacyAttrs).not.toBeNull();
        expect(legacyAttrs?.text).toBe('auto');
      } finally {
        restoreAttrSeam();
      }
      git(root, 'rm', '-q', '.gitattributes');
      git(root, 'commit', '-q', '-m', 'remove attr');
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });

      // 3. outside-voice#7: Clean committed file whose HEAD blob already matches sources.last_commit (DB-only drift) must NOT classify as pending_import.
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id='default'");
      const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const dbOnlyDrift = await classifyFileDrift(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id, binding,
        root, path: file(root), slug, operation: 'remember',
        snapshot: { ...snap, page: { ...snap.page, compiled_truth: 'Diverged DB body.' } },
        fastImportEnabled: true,
      });
      expect(dbOnlyDrift.kind).toBe('true_divergence');

      // 4. outside-voice#2: Strict (canonical_git=true) binding still enforces three-way HEAD fence even when git_durability is disabled.
      const diskNow = readFileSync(file(root));
      const origText = diskNow.toString('utf8');
      writeFileSync(file(root), `${origText}\nExternal strict HEAD note.\n`);
      git(root, 'add', '--', `${slug}.md`);
      git(root, 'commit', '-q', '-m', 'strict HEAD move');
      writeFileSync(file(root), diskNow);
      const strictFence = await checkMatchedFileHeadFence(engine, {
        sourceId: 'default', sourceIncarnation: src.incarnation, worktreeId: binding.worktree_id,
        binding: { ...binding, canonical_git: true, git_durability: 'disabled' } as any,
        root, path: file(root), slug, snapshot: snap, diskBytes: diskNow, localExec: false,
      });
      expect(strictFence.ok).toBe(false);

      // 5. p2 specialist-batched#1: publishMutation refuses cleanly when an external commit moves HEAD to foreign bytes between prepare and publish.
      git(root, 'checkout', 'HEAD', '--', `${slug}.md`);
      await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
      await disposePersistenceConsumer(engine);
      const snap2 = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const diskBefore = readFileSync(file(root));
      const nextBody = `${diskBefore.toString('utf8')}\nPrepared update.\n`;
      const admitted = await withRegisteredLocalWriter(engine, 'cli', async writer => admitWrite(engine, {
        principal: writer.principal, operation: 'put_page', sourceId: 'default', sourceIncarnation: src.incarnation,
        slug, pageId: snap2.page.id, requestId: randomUUID(),
        callerIntent: { slug, content: nextBody, expected_revision: snap2.revision },
        intent: { slug, content: nextBody, expected_revision: snap2.revision },
        authority: { version: 1, principal: writer.principal, remote: false, scopes: ['write'], operations: null, slugPrefixes: null, sourceId: 'default', sourceIncarnation: src.incarnation },
        worktreeId: binding.worktree_id, topologyGeneration: binding.topology_generation, deferrable: false,
      }));
      const claimed = await claimNextWrite(engine, localHostId(), 60_000);
      const prepared = await preparePageMutation(engine, claimed!, ctx.config);
      expect(prepared.file?.expectedHeadPin).toBeDefined();
      // External commit moves HEAD to foreign bytes while disk is restored to expectedBeforeHash!
      writeFileSync(file(root), `${diskBefore.toString('utf8')}\nForeign commit after prepare.\n`);
      git(root, 'add', '--', `${slug}.md`);
      git(root, 'commit', '-q', '-m', 'foreign commit after prepare');
      writeFileSync(file(root), diskBefore);
      const refused = await publishMutation(engine, claimed!, prepared, localHostId());
      expect(refused.state).toBe('conflict');
      expect(refused.error_code).toBe('source_changed');
      expect(readFileSync(file(root)).equals(diskBefore)).toBe(true);
    }, { setup, databaseUrl }), 120_000);

    test('!raw_sql capability arm returns excluded/ok without touching executeRaw, and commitGitTargets fails closed on wrong mode', async () => {
      const noRawEngine = {
        kind: 'rust' as const,
        capabilities: new Set(),
        executeRaw: () => { throw new Error('executeRaw must NEVER be called when raw_sql is false'); },
      } as unknown as BrainEngine;
      const binding = { source_id: 'default', worktree_id: randomUUID(), local_path: '/tmp/nonexistent', relative_path: '', canonical_git: false } as any;
      const verdict = await classifyFileDrift(noRawEngine, {
        sourceId: 'default', sourceIncarnation: randomUUID(), worktreeId: binding.worktree_id, binding,
        root: '/tmp/nonexistent', path: '/tmp/nonexistent/a.md', slug: 'a', operation: 'remember',
        snapshot: { page: { id: 1, slug: 'a', source_path: 'a.md', deleted_at: null }, revision: '1', tags: [], withdrawals: [] } as any,
        fastImportEnabled: true,
      });
      expect(verdict.kind).toBe('excluded');
      const fence = await checkMatchedFileHeadFence(noRawEngine, {
        sourceId: 'default', sourceIncarnation: randomUUID(), worktreeId: binding.worktree_id, binding,
        root: '/tmp/nonexistent', path: '/tmp/nonexistent/a.md', slug: 'a',
        snapshot: { page: { id: 1, slug: 'a', source_path: 'a.md', deleted_at: null }, revision: '1', tags: [], withdrawals: [] } as any,
        diskBytes: Buffer.from('hi'), localExec: false,
      });
      expect(fence).toEqual({ ok: true });
      // Sanity check zero-LLM import path: commitGitTargets returns empty map on empty targets.
      expect((await commitGitTargets('/tmp', [])).size).toBe(0);
    });

    test('Pass 3 regressions (#3, #4, #5, #6a): staged index guard, core.fileMode=false, hard-safety reason sync, and unborn-vs-unreadable HEAD fence', () => managedBrain(async ({ engine, ctx, root }) => {
      await seedAndSync(engine, ctx, root);
      await engine.setConfig('persistence.three_way_head_fence', 'true'); resetWriteSwitches();
      const binding = (await getWorktreeBinding(engine, 'default'))!;
      const rel = `${slug}.md`;

      // #5: HARD_SAFETY_DIVERGENCE_REASONS stays synced with BOUNDED_FILE_READ_ERRORS while absent_in_head/index allow fallthrough.
      for (const reason of BOUNDED_FILE_READ_ERRORS) {
        expect(isHardSafetyDivergence(reason)).toBe(true);
      }
      expect(isHardSafetyDivergence('unsafe_git_state:staged_only_diff')).toBe(true);
      expect(isHardSafetyDivergence('unsafe_git_state:absent_in_head')).toBe(false);
      expect(isHardSafetyDivergence('unsafe_git_state:absent_in_index')).toBe(false);

      // #4: core.fileMode=false skips only the working-tree exec-bit mismatch check in inspectGitPathAsync.
      const baseBytes = readFileSync(file(root));
      chmodSync(file(root), 0o755);
      await gitAsync(root, 'config', 'core.fileMode', 'true');
      const strictMode = await inspectGitPathAsync(root, rel, baseBytes, true);
      expect(strictMode.kind).toBe('unsafe_git_state');
      expect(strictMode.reason).toBe('mode_mismatch');
      await gitAsync(root, 'config', 'core.fileMode', 'false');
      const ignoredMode = await inspectGitPathAsync(root, rel, baseBytes, true);
      expect(ignoredMode.kind).toBe('clean_committed');
      await gitAsync(root, 'config', 'core.fileMode', 'true');
      chmodSync(file(root), 0o644);

      // #3a: refreshExpectedHeadPinUnderLock rejects staged_only_diff even when HEAD and disk still match the prepared pin.
      const cleanBefore = await inspectGitPathAsync(root, rel, baseBytes, false);
      expect(cleanBefore.kind).toBe('clean_committed');
      const headPin = { mode: cleanBefore.headMode!, head_blob_before: cleanBefore.headBlobOid! };
      writeFileSync(file(root), `${baseBytes.toString('utf8')}\nStaged edit only.\n`);
      await gitAsync(root, 'add', '--', rel);
      writeFileSync(file(root), baseBytes); // HEAD === disk === baseBytes, index === staged edit!
      const refreshed = await refreshExpectedHeadPinUnderLock({
        root, path: file(root), expectedHeadPin: headPin, expectedBeforeHash: sha256(baseBytes),
      });
      expect(refreshed.ok).toBe(false);
      if (!refreshed.ok) expect(refreshed.reason).toBe('head_changed_before_publish:staged_only_diff');

      // #3b: commitGitTargets refuses to overwrite uncoordinated staged index edits on pinned paths.
      const plannedText = `${baseBytes.toString('utf8')}\nPlanned gbrain write.\n`;
      writeFileSync(file(root), plannedText);
      const gitResults = await commitGitTargets(
        root, [rel], undefined, undefined, undefined,
        new Map([[rel, sha256(Buffer.from(plannedText, 'utf8'))]]),
        undefined,
        new Map([[rel, headPin]]),
      );
      const targetRes = gitResults.get(rel);
      expect(targetRes).toBeInstanceOf(Error);
      expect((targetRes as { code?: string; detail?: string }).code).toBe('git_target_changed');
      expect((targetRes as { detail?: string }).detail).toBe('head_pin_mismatch');
      // Index still holds the staged edit (not overwritten by git add).
      expect(await gitAsync(root, 'diff', '--cached', '--', rel)).toContain('Staged edit only.');
      await gitAsync(root, 'reset', '-q', 'HEAD', '--', rel);
      await gitAsync(root, 'checkout', 'HEAD', '--', rel);

      // #3c (Astra catch): staged 100755 entry with same bytes as 100644 planned file is rejected (not overwritten by git add -u).
      writeFileSync(file(root), plannedText);
      chmodSync(file(root), 0o755);
      await gitAsync(root, 'add', '--', rel);
      chmodSync(file(root), 0o644);
      const modeConflictRes = await commitGitTargets(
        root, [rel], undefined, undefined, undefined,
        new Map([[rel, sha256(Buffer.from(plannedText, 'utf8'))]]),
        undefined,
        new Map([[rel, headPin]]),
      );
      expect(modeConflictRes.get(rel)).toBeInstanceOf(Error);
      expect((modeConflictRes.get(rel) as { code?: string; detail?: string }).code).toBe('git_target_changed');
      expect((modeConflictRes.get(rel) as { detail?: string }).detail).toBe('head_pin_mismatch');
      expect(await gitAsync(root, 'ls-files', '-s', '--', rel)).toContain('100755 ');
      // Even with core.fileMode=false, an explicit staged +x mode differing from HEAD (100644) MUST still refuse.
      await gitAsync(root, 'config', 'core.fileMode', 'false');
      const modeConflictNoFileMode = await commitGitTargets(
        root, [rel], undefined, undefined, undefined,
        new Map([[rel, sha256(Buffer.from(plannedText, 'utf8'))]]),
        undefined,
        new Map([[rel, headPin]]),
      );
      expect(modeConflictNoFileMode.get(rel)).toBeInstanceOf(Error);
      expect((modeConflictNoFileMode.get(rel) as { code?: string; detail?: string }).code).toBe('git_target_changed');
      expect((modeConflictNoFileMode.get(rel) as { detail?: string }).detail).toBe('head_pin_mismatch');
      await gitAsync(root, 'config', 'core.fileMode', 'true');
      await gitAsync(root, 'reset', '-q', 'HEAD', '--', rel);
      await gitAsync(root, 'checkout', 'HEAD', '--', rel);

      // #6a: assertNewFileHeadFence fences unborn branches with absent pin, and fails closed on unreadable HEAD.
      const unbornDir = mkdtempSync(join(tmpdir(), 'gbrain-unborn-'));
      try {
        await gitAsync(unbornDir, 'init', '-q', '-b', 'main');
        const unbornPin = await assertNewFileHeadFence(engine, {
          row: { source_id: 'default', worktree_id: binding.worktree_id, slug: 'notes/fresh' },
          binding: { ...binding, local_path: unbornDir, relative_path: '', canonical_git: true },
          root: unbornDir,
          path: join(unbornDir, 'notes/fresh.md'),
        });
        expect(unbornPin).toEqual({ mode: 'absent', head_blob_before: 'absent' });

        // Existing branch ref pointing at a missing/corrupt commit object (symbolic-ref succeeds while HEAD^{commit} fails) -> MUST fail closed!
        const corruptDir = mkdtempSync(join(tmpdir(), 'gbrain-corrupt-obj-'));
        try {
          await gitAsync(corruptDir, 'init', '-q', '-b', 'main');
          await gitAsync(corruptDir, 'config', 'user.email', 'test@example.com');
          await gitAsync(corruptDir, 'config', 'user.name', 'Test');
          // `git commit` starts upkeep in the background; a lock it removes mid-delete makes rmSync leave the objects in place.
          await gitAsync(corruptDir, 'config', 'maintenance.auto', 'false');
          writeFileSync(join(corruptDir, 'seed.md'), 'seed\n');
          await gitAsync(corruptDir, 'add', 'seed.md');
          await gitAsync(corruptDir, 'commit', '-q', '-m', 'seed');
          rmSync(join(corruptDir, '.git', 'objects'), { recursive: true, force: true });
          expect(existsSync(join(corruptDir, '.git', 'objects'))).toBe(false);
          await expect(assertNewFileHeadFence(engine, {
            row: { source_id: 'default', worktree_id: binding.worktree_id, slug: 'notes/fresh' },
            binding: { ...binding, local_path: corruptDir, relative_path: '', canonical_git: true },
            root: corruptDir,
            path: join(corruptDir, 'notes/fresh.md'),
          })).rejects.toMatchObject({ code: 'source_changed' });
        } finally {
          rmSync(corruptDir, { recursive: true, force: true });
        }

        // Corrupt .git/HEAD so rev-parse & symbolic-ref both fail -> must throw source_changed (fail-closed).
        writeFileSync(join(unbornDir, '.git', 'HEAD'), 'not-a-ref-or-oid\n');
        await expect(assertNewFileHeadFence(engine, {
          row: { source_id: 'default', worktree_id: binding.worktree_id, slug: 'notes/fresh' },
          binding: { ...binding, local_path: unbornDir, relative_path: '', canonical_git: true },
          root: unbornDir,
          path: join(unbornDir, 'notes/fresh.md'),
        })).rejects.toMatchObject({ code: 'source_changed' });

        // Default-off regression guard: malformed gbrain.yml on non-strict source with switches OFF must NOT fail clean writes.
        await engine.setConfig('persistence.three_way_head_fence', 'false'); resetWriteSwitches();
        writeFileSync(join(root, 'gbrain.yml'), 'storage: [malformed\n');
        const cleanWriteWithBadYml = await submitRememberMutation(ctx, { fact: 'Clean write with switches off and malformed gbrain.yml', entity: slug, provenance: 'test', visibility: 'world' });
        expect(cleanWriteWithBadYml.status).toBe('inserted');
        unlinkSync(join(root, 'gbrain.yml'));
      } finally {
        rmSync(unbornDir, { recursive: true, force: true });
      }
    }, { setup, databaseUrl }), 120_000);
  });
}
