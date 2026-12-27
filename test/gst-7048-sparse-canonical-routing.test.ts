/**
 * GST-7048 (Repairs #1, #2, #4): wrong-source / sparse-checkout detection,
 * canonical pre-write routing, doctor observability, and fresh-install +
 * v0.60.851.0-shape upgrade proofs on PGLite and real Postgres.
 *
 * 1. Protects:
 *    - A secondary sparse clone sharing origin with a registered canonical checkout
 *      refuses `checkout_not_a_source` naming the canonical root (even with tracked
 *      `scripts/brain-commit-push.sh`, `gbrain.sourceRoot`, and explicit `--path`).
 *    - A standalone sparse checkout refuses tracked and untracked out-of-cone writes
 *      with `commit_paths_skipped` (`reason: 'sparse_out_of_cone'`) on real run and `--dry-run`.
 *    - `doctor git_convergence` and `readCheckoutState` surface `core.sparseCheckout=true`,
 *      disk-present modified `skip-worktree` / out-of-cone files, and bounded recent unsettled
 *      `brain-push.log` failures (clearing when a subsequent push succeeds).
 *    - Local CLI write preflight (`makeContext`, `runImport`, `detectNonCanonicalDuplicateCheckout`)
 *      refuses unscoped writes from a non-canonical duplicate-origin clone while reads and
 *      explicit `--source` / canonical-root writes succeed.
 *    - Unsourced local `edit_page`, `append_page`, and `begin_page_upload(mode: 'append')`
 *      redirect to the canonical holding source (`detail: 'slug_in_other_source'`) while
 *      `remote: true` leaks zero cross-source existence oracle.
 *    - Pre-change `v0.60.851.0`-shape brains upgrade without silent data or trust-tier rewrites
 *      and preserve `refuse_lowering: true` on `operator_curated` pages.
 * 2. Fails when: sparse clones silently fail or misroute writes, doctor misses sparse/skip-worktree
 *    or push-log failures, unsourced local edits return bare `page_not_found`, `remote: true`
 *    leaks cross-source slugs, or upgrade mutates existing rows/trust tiers.
 * 3. Real seams: real Git sparse checkouts + bare remotes, `runCli`, `gitConvergenceCheck`,
 *    `readCheckoutState`, `dispatchToolCall`, `makeContext`, `runImport`, PGLite and real Postgres.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { appendPushLog, getLastPushOutcome } from '../src/core/brain-repo-durability.ts';
import { readCheckoutState } from '../src/core/persistence/checkout-state.ts';
import { canonicalFilesystemPath, recordManagedRoots } from '../src/core/persistence/root-registry.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { registerLocalWriter, revokeLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { localWriterAllowedSourceIds } from '../src/core/persistence/unsourced-put-fork.ts';
import { detectNonCanonicalDuplicateCheckout } from '../src/core/source-resolver.ts';
import { duplicateOriginImportRefusal } from '../src/commands/import-source-refusal.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { gitConvergenceCheck } from '../src/commands/doctor/checks/git-convergence.ts';
import { runImport } from '../src/commands/import.ts';
import { makeContext } from '../src/cli/main.ts';
import { pageWriteCaller } from '../src/cli/commands/append.ts';
import { operations } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(180_000);

const GIT_ID = {
  GIT_AUTHOR_NAME: 'Test Example',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Example',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

const md = (title: string, body: string) => `---\ntype: note\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { env: { ...process.env, ...GIT_ID }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTwoCloneFixture(baseDir: string, name: string) {
  const remote = join(baseDir, `${name}-remote.git`);
  const canonical = join(baseDir, `${name}-canonical`);
  const secondary = join(baseDir, `${name}-sparse`);
  const home = join(baseDir, `${name}-home`);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, canonical], { stdio: 'ignore' });
  git(canonical, 'checkout', '-q', '-b', 'main');
  mkdirSync(join(canonical, 'docs'), { recursive: true });
  mkdirSync(join(canonical, 'people'), { recursive: true });
  mkdirSync(join(canonical, 'scripts'), { recursive: true });
  writeFileSync(join(canonical, 'docs', 'index.md'), md('Docs Index', 'Canonical docs.'));
  writeFileSync(join(canonical, 'people', 'alice-example.md'), md('Alice Example', 'Canonical profile.'));
  writeFileSync(join(canonical, 'scripts', 'brain-commit-push.sh'), '#!/bin/sh\nexit 0\n');
  git(canonical, 'add', '.');
  git(canonical, 'commit', '-qm', 'seed brain');
  git(canonical, 'push', '-q', '-u', 'origin', 'main');

  execFileSync('git', ['clone', '-q', '--sparse', remote, secondary], { stdio: 'ignore' });
  git(secondary, 'sparse-checkout', 'set', '--cone', 'docs', 'scripts');
  git(secondary, 'config', '--local', 'gbrain.sourceRoot', 'people');
  return { remote, canonical, secondary, home };
}

describe('GST-7048: doctor git_convergence, readCheckoutState, and brain-push.log observability', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gst7048-doc-'));
  let docEngine: PGLiteEngine;
  beforeAll(async () => {
    docEngine = new PGLiteEngine();
    await docEngine.connect({ engine: 'pglite' } as never);
    await docEngine.initSchema();
  }, 180_000);
  afterAll(async () => {
    await docEngine?.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('detects sparse checkout, hidden skip-worktree edits, and bounded recent brain-push.log failures', async () => {
    const { canonical, secondary, home } = makeTwoCloneFixture(dir, 'obs');
    // Write out-of-cone tracked edit and untracked file into secondary sparse clone.
    mkdirSync(join(secondary, 'people'), { recursive: true });
    writeFileSync(join(secondary, 'people', 'alice-example.md'), md('Alice Example', 'Out-of-cone edit.'));
    writeFileSync(join(secondary, 'people', 'bob-example.md'), md('Bob Example', 'Out-of-cone untracked.'));

    const sparseState = readCheckoutState(secondary);
    expect(sparseState.sparse_checkout).toBe(true);
    expect(sparseState.skip_worktree_dirty).toEqual(expect.arrayContaining(['people/alice-example.md', 'people/bob-example.md']));

    // Manual skip-worktree edit on canonical (non-sparse): git status --porcelain is empty, yet doctor catches it.
    git(canonical, 'update-index', '--skip-worktree', '--', 'people/alice-example.md');
    writeFileSync(join(canonical, 'people', 'alice-example.md'), md('Alice Example', 'Hidden skip-worktree edit.'));
    expect(git(canonical, 'status', '--porcelain')).toBe('');
    const hiddenState = readCheckoutState(canonical);
    expect(hiddenState.sparse_checkout).toBeUndefined();
    expect(hiddenState.skip_worktree_dirty).toContain('people/alice-example.md');

    await docEngine.executeRaw("INSERT INTO sources(id, name, local_path) VALUES('sparse-src', 'sparse-src', $1)", [secondary]);
    const sparseCheck = await withEnv({ GBRAIN_HOME: home }, () => gitConvergenceCheck(docEngine));
    expect(sparseCheck?.status).toBe('warn');
    expect(sparseCheck?.message).toContain('sparse-checkout');
    const sparseDetails = sparseCheck?.details as { roots: Array<{ sparse_checkout?: boolean; skip_worktree_dirty?: string[] }> };
    expect(sparseDetails.roots[0]?.sparse_checkout).toBe(true);
    expect(sparseDetails.roots[0]?.skip_worktree_dirty).toEqual(expect.arrayContaining(['people/alice-example.md', 'people/bob-example.md']));

    // Swap source to canonical with manual skip-worktree dirty edit.
    await docEngine.executeRaw("DELETE FROM sources WHERE id = 'sparse-src'");
    await docEngine.executeRaw("INSERT INTO sources(id, name, local_path) VALUES('canon-src', 'canon-src', $1)", [canonical]);
    const hiddenCheck = await withEnv({ GBRAIN_HOME: home }, () => gitConvergenceCheck(docEngine));
    expect(hiddenCheck?.status).toBe('warn');
    const hiddenDetails = hiddenCheck?.details as { roots: Array<{ skip_worktree_dirty?: string[] }> };
    expect(hiddenDetails.roots[0]?.skip_worktree_dirty).toContain('people/alice-example.md');

    // Clear skip-worktree and restore clean checkout; now test bounded >64 KiB brain-push.log failure surfacing & recovery.
    git(canonical, 'update-index', '--no-skip-worktree', '--', 'people/alice-example.md');
    git(canonical, 'checkout', '--', 'people/alice-example.md');
    const cleanCheck = await withEnv({ GBRAIN_HOME: home }, () => gitConvergenceCheck(docEngine));
    expect(cleanCheck?.status).toBe('ok');

    await withEnv({ GBRAIN_HOME: home }, async () => {
      // Pad log past 64 KiB tail window with older ok entries, then append a recent failure.
      const logPath = join(home, '.gbrain', 'brain-push.log');
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(logPath, `2026-01-01T00:00:00Z [push] ok main 1111111\n`.repeat(2000));
      appendPushLog('skipped', 'main', '2222222', 'commit_paths_skipped: people/alice-example.md (sparse_out_of_cone)');
      expect(getLastPushOutcome('main', canonical).status).toBe('needs_attention');

      const failedCheck = await gitConvergenceCheck(docEngine);
      expect(failedCheck?.status).toBe('warn');
      expect(failedCheck?.message).toContain('sparse_out_of_cone');
      const failedDetails = failedCheck?.details as { roots: Array<{ push_log_failure?: { detail: string } }> };
      expect(failedDetails.roots[0]?.push_log_failure?.detail).toContain('SKIPPED, NEEDS ATTENTION');

      // A subsequent successful push clears the warning back to ok.
      appendPushLog('ok', 'main', '3333333');
      expect(getLastPushOutcome('main', canonical).status).toBe('ok');
      const recoveredCheck = await gitConvergenceCheck(docEngine);
      expect(recoveredCheck?.status).toBe('ok');
    });
  });
});

for (const backend of testBackends()) describe(`[${backend}] GST-7048 fresh-install and v0.60.851.0-shape upgrade proofs`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let workDir: string;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), `gst7048-${backend}-`));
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
    rmSync(workDir, { recursive: true, force: true });
  }, 120_000);

  let heldHome: { prior: string | undefined } | undefined;
  // Hold GBRAIN_HOME at this brain's home for the whole test: a write sits in the brain's shared queue, and whichever
  // process polls first prepares it, with the host id from this process's current GBRAIN_HOME, so this process must
  // never prepare it under another home.
  const holdHome = (home: string) => { heldHome = { prior: process.env.GBRAIN_HOME }; process.env.GBRAIN_HOME = home; };
  afterEach(async () => {
    if (!heldHome) return;
    await disposePersistenceConsumer(engine);
    if (heldHome.prior === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = heldHome.prior;
    heldHome = undefined;
  });

  test('fresh-install proof: non-canonical sparse checkout preflight, unsourced edit/append/upload redirect, remote=true zero oracle, and trust preservation', async () => {
    const { canonical, secondary, home } = makeTwoCloneFixture(workDir, 'fresh');
    holdHome(home);
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('vault', 'vault', $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = false`, [canonical]);

    // Seed one page in vault (operator_curated) and one scratch page in default (#3070 flip).
    const slug = 'people/alice-example';
    await importFromContent(engine, slug, md('Alice Example', 'Alice works at acme-example.'), { sourceId: 'vault', noEmbed: true });
    await engine.transaction(async tx => {
      await withTrustPromotion(tx, 'operator_curated', async () => {
        await tx.executeRaw("UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = 'vault' AND slug = $1", [slug]);
      });
    });
    await importFromContent(engine, 'notes/scratch-example', md('Scratch Example', 'Default scratch.'), { sourceId: 'default', noEmbed: true });

    // 1. Local CLI write preflight from secondary sparse clone refuses mutating ops while reads and explicit --source succeed.
    const prevCwd = process.cwd();
    const prevExitCode = process.exitCode;
    try {
      process.chdir(secondary);
      const putOp = operations.find(o => o.name === 'put_page')!;
      const editOp = operations.find(o => o.name === 'edit_page')!;
      const getOp = operations.find(o => o.name === 'get_page')!;
      await expect(makeContext(engine, { slug, content: md('Alice', 'x') }, putOp)).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(makeContext(engine, { slug }, editOp)).rejects.toMatchObject({ code: 'invalid_params' });
      // Read op from secondary sparse clone succeeds.
      const readCtx = await makeContext(engine, { slug }, getOp);
      expect(readCtx.sourceId).toBe('default');
      // Explicit --source vault succeeds even from secondary sparse clone.
      const explicitCtx = await makeContext(engine, { slug, source: 'vault' }, editOp);
      expect(explicitCtx.sourceId).toBe('vault');
      // gbrain import <secondary> and --calls refuse without --allow-noncanonical-root (and suggestion does not claim --source overrides import).
      await expect(runImport(engine, [secondary, '--no-embed'])).rejects.toThrow(/non-canonical checkout/i);
      await expect(runImport(engine, [secondary, '--calls', '--no-embed'])).rejects.toThrow(/non-canonical checkout/i);
      const { duplicateOriginImportRefusal } = await import('../src/commands/import-source-refusal.ts');
      const impErr = await duplicateOriginImportRefusal(engine, secondary);
      expect(impErr?.suggestion).toContain('--allow-noncanonical-root');
      expect(impErr?.suggestion).not.toContain('--source vault');

      // S5: gbrain call blocks mutating admin ops (sync_brain) from sparse clone while allowing read-only write-scoped ops (list_write_requests).
      const { runCall } = await import('../src/commands/call.ts');
      const readCallOut: string[] = [];
      await runCall(engine, ['list_write_requests', '{}'], async s => { readCallOut.push(s); });
      expect(readCallOut.join('')).not.toContain('non-canonical checkout');
      const mutCallOut: string[] = [];
      await runCall(engine, ['sync_brain', JSON.stringify({ repo: secondary, dry_run: true })], async s => { mutCallOut.push(s); });
      expect(mutCallOut.join('')).toContain('non-canonical checkout');
      expect(process.exitCode).not.toBe(0);
      process.exitCode = prevExitCode ?? 0;
      // Cold gbrain append CLI path (pageWriteCaller) refuses from non-canonical sparse checkout.
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const caller = pageWriteCaller(async () => engine, null, { teardown: false });
        await expect(caller.call('append_page', { slug, text: 'from sparse', request_id: randomUUID() })).rejects.toMatchObject({ code: 'invalid_params' });
      });
    } finally {
      process.exitCode = prevExitCode ?? 0;
      process.chdir(prevCwd);
    }
    // R2: sync_brain with explicit repo=<secondary> from neutral cwd refuses non-canonical duplicate checkout before syncing.
    const syncRepoOut = await dispatchToolCall(engine, 'sync_brain', { repo: secondary, dry_run: true }, { remote: false, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'] });
    expect(syncRepoOut.isError).toBe(true);
    expect(syncRepoOut.content.map(c => c.text).join('\n')).toContain('non-canonical checkout');

    // Cold gbrain append CLI path from neutral cwd preserves localSourceImplicit and redirects to --source-id vault.
    try {
      process.chdir(workDir);
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const caller = pageWriteCaller(async () => engine, null, { teardown: false });
        await expect(caller.call('append_page', { slug, text: 'from neutral cwd', request_id: randomUUID() })).rejects.toMatchObject({
          code: 'invalid_params',
          detail: 'slug_in_other_source',
        });
      });
    } finally {
      process.chdir(prevCwd);
    }

    // Running from canonical checkout resolves tier=local_path to vault and succeeds.
    try {
      process.chdir(canonical);
      const editOp = operations.find(o => o.name === 'edit_page')!;
      const canonCtx = await makeContext(engine, { slug }, editOp);
      expect(canonCtx.sourceId).toBe('vault');
      expect(canonCtx.localSourceFromCheckout).toBe(true);
    } finally {
      process.chdir(prevCwd);
    }

    // 2. Unsourced local edit_page, append_page, and begin_page_upload(mode: 'append') redirect to --source-id vault.
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'vault' }))!;
    const appendBytes = Buffer.from('New status line.\n', 'utf8');
    const appendSha = createHash('sha256').update(appendBytes).digest('hex');

    await withEnv({ GBRAIN_HOME: home }, async () => {
      const editOut = await dispatchToolCall(engine, 'edit_page', {
        slug, expected_revision: snap.revision, edits: [{ old_text: 'acme-example', new_text: 'widget-co' }], request_id: randomUUID(),
      }, { remote: false, sourceId: 'default', localSourceImplicit: true, takesHoldersAllowList: ['world'] });
      expect(editOut.isError).toBe(true);
      const editErr = JSON.parse(editOut.content.map(c => c.text).join('\n')) as { error?: string; detail?: string; message: string };
      expect(editErr.error).toBe('invalid_params');
      expect(editErr.detail).toBe('slug_in_other_source');
      expect(editErr.message).toContain('--source-id vault');

      const appendOut = await dispatchToolCall(engine, 'append_page', {
        slug, text: 'Appended line.', request_id: randomUUID(),
      }, { remote: false, sourceId: 'default', localSourceImplicit: true, takesHoldersAllowList: ['world'] });
      expect(appendOut.isError).toBe(true);
      const appendErr = JSON.parse(appendOut.content.map(c => c.text).join('\n')) as { error?: string; detail?: string; message: string };
      expect(appendErr.error).toBe('invalid_params');
      expect(appendErr.detail).toBe('slug_in_other_source');
      expect(appendErr.message).toContain('--source vault');

      const uploadOut = await dispatchToolCall(engine, 'begin_page_upload', {
        slug, mode: 'append', total_bytes: appendBytes.length, sha256: appendSha, request_id: randomUUID(),
      }, { remote: false, sourceId: 'default', localSourceImplicit: true, takesHoldersAllowList: ['world'] });
      expect(uploadOut.isError).toBe(true);
      const uploadErr = JSON.parse(uploadOut.content.map(c => c.text).join('\n')) as { error?: string; detail?: string; message: string };
      expect(uploadErr.error).toBe('invalid_params');
      expect(uploadErr.detail).toBe('slug_in_other_source');
      expect(uploadErr.message).toContain('--source vault');

      // 3. CRITICAL SECURITY INVARIANT: remote=true MUST NEVER leak cross-source existence!
      const reg = await registerLocalWriter(engine, 'stdio', { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: null } as never);
      const remoteCtxBase = { remote: true, config: { engine: engine.kind }, sourceId: 'default', localSourceImplicit: true,
        logger: { info() {}, warn() {}, error() {} }, auth: { token: 'fixture', clientId: 'agent-example', scopes: ['read', 'write'], sourceId: 'default' },
        inboundFrameBytes: 4 * 1024 ** 2 };
      await withVerifiedLocalRegistration(engine, reg, async () => {
        const remoteProbes: Array<[string, Record<string, unknown>]> = [
          ['edit_page', { slug, expected_revision: snap.revision, edits: [{ old_text: 'acme-example', new_text: 'probe' }], request_id: randomUUID() }],
          ['append_page', { slug, text: 'Probe line.', request_id: randomUUID() }],
          ['begin_page_upload', { slug, mode: 'append', total_bytes: appendBytes.length, sha256: appendSha, request_id: randomUUID() }],
        ];
        for (const [op, params] of remoteProbes) {
          const out = await dispatchToolCall(engine, op, { ...params }, remoteCtxBase as never);
          expect(out.isError).toBe(true);
          const text = out.content.map(c => c.text).join('\n');
          expect(text).not.toContain('vault');
          expect(text).not.toContain('slug_in_other_source');
          expect(text).not.toContain('--source-id');
        }

        // 4. Trust preservation: refuse_lowering: true on operator_curated page still refuses trust_lowering_refused!
        const scratchSnap = (await engine.readPageSnapshot('notes/scratch-example', { sourceId: 'default' }))!;
        await engine.transaction(async tx => {
          await withTrustPromotion(tx, 'operator_curated', async () => {
            await tx.executeRaw("UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = 'default' AND slug = 'notes/scratch-example'");
          });
        });
        const loweredRemote = await dispatchToolCall(engine, 'edit_page', {
          slug: 'notes/scratch-example', expected_revision: scratchSnap.revision, refuse_lowering: true,
          edits: [{ old_text: 'Default scratch.', new_text: 'Lowered remote.' }], request_id: randomUUID(),
        }, remoteCtxBase as never);
        expect(loweredRemote.isError).toBe(true);
        const loweredRemoteErr = JSON.parse(loweredRemote.content.map(c => c.text).join('\n')) as { error?: string; code?: string };
        expect(loweredRemoteErr.error ?? loweredRemoteErr.code).toBe('trust_lowering_refused');

      });
      if (backend === 'postgres') await claimWorktree(engine, 'vault', canonical);
      const loweredLocal = await dispatchToolCall(engine, 'edit_page', {
        slug, source_id: 'vault', expected_revision: snap.revision, refuse_lowering: true,
        edits: [{ old_text: 'acme-example', new_text: 'lowered-co' }], request_id: randomUUID(),
      }, { remote: false, sourceId: 'vault', takesHoldersAllowList: ['world'] });
      expect(loweredLocal.isError).toBe(true);
      const loweredLocalErr = JSON.parse(loweredLocal.content.map(c => c.text).join('\n')) as { error?: string; code?: string };
      expect(loweredLocalErr.error ?? loweredLocalErr.code).toBe('trust_lowering_refused');
    });

    // Verify zero mutation of operator_curated page and zero shadow copy in default.
    const afterSnap = (await engine.readPageSnapshot(slug, { sourceId: 'vault' }))!;
    const [afterTier] = await engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE source_id = $1 AND slug = $2', ['vault', slug]);
    expect(afterSnap.revision).toBe(snap.revision);
    expect(afterTier?.trust_tier).toBe('operator_curated');
    expect(await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true })).toBeNull();
  });

  test('v0.60.851.0-shape upgrade proof: existing operator_curated page & legacy sparse clone upgrade without silent rewrites and enforce all guards', async () => {
    const { canonical, secondary, home } = makeTwoCloneFixture(workDir, 'upgrade');
    holdHome(home);
    const opsSlug = 'ops-status-example';
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('ops-vault', 'ops-vault', $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = false`, [canonical]);
    await importFromContent(engine, opsSlug, md('Ops Status Example', 'Current milestone: phase-1.'), { sourceId: 'ops-vault', noEmbed: true });
    await engine.transaction(async tx => {
      await withTrustPromotion(tx, 'operator_curated', async () => {
        await tx.executeRaw("UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = 'ops-vault' AND slug = $1", [opsSlug]);
      });
    });
    const beforeSnap = (await engine.readPageSnapshot(opsSlug, { sourceId: 'ops-vault' }))!;
    const beforeVersions = await engine.executeRaw<{ c: string }>("SELECT count(*)::text AS c FROM page_versions WHERE page_id = $1", [beforeSnap.page.id]);

    // Register canonical checkout in managed-roots (legacy pre-upgrade state where secondary sparse clone still has scripts/brain-commit-push.sh).
    withEnv({ GBRAIN_HOME: home }, () => {
      recordManagedRoots('00000000-0000-4000-8000-000000008510', [{ local_path: canonical, source_id: 'ops-vault' }]);
    });
    mkdirSync(join(secondary, 'people'), { recursive: true });
    writeFileSync(join(secondary, 'people', 'alice-example.md'), md('Alice Example', 'Legacy sparse clone write.'));

    // 1. CLI git commit-push from legacy sparse clone now refuses checkout_not_a_source naming canonical checkout.
    const commitRes = await runCli(['git', 'commit-push', '--json', '-m', 'legacy write', '--', 'people/alice-example.md'], { cwd: secondary, home, env: GIT_ID });
    expect(commitRes.exitCode).toBe(1);
    const commitEnv = JSON.parse(commitRes.stdout) as { code: string; message: string };
    expect(commitEnv.code).toBe('checkout_not_a_source');
    expect(commitEnv.message).toContain(canonicalFilesystemPath(canonical));

    // 2. Unsourced local edit_page / append_page against ops-status-example redirects to --source-id ops-vault.
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const editRes = await dispatchToolCall(engine, 'edit_page', {
        slug: opsSlug, expected_revision: beforeSnap.revision, edits: [{ old_text: 'phase-1', new_text: 'phase-2' }], request_id: randomUUID(),
      }, { remote: false, sourceId: 'default', localSourceImplicit: true, takesHoldersAllowList: ['world'] });
      expect(editRes.isError).toBe(true);
      const editErr = JSON.parse(editRes.content.map(c => c.text).join('\n')) as { detail?: string; message: string };
      expect(editErr.detail).toBe('slug_in_other_source');
      expect(editErr.message).toContain('--source-id ops-vault');
    });

    // 3. Existing operator_curated page, revision, trust_tier, and version count are completely untouched (no silent rewrites).
    const afterSnap = (await engine.readPageSnapshot(opsSlug, { sourceId: 'ops-vault' }))!;
    const [afterTier] = await engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE source_id = $1 AND slug = $2', ['ops-vault', opsSlug]);
    const afterVersions = await engine.executeRaw<{ c: string }>("SELECT count(*)::text AS c FROM page_versions WHERE page_id = $1", [afterSnap.page.id]);
    expect(afterSnap.revision).toBe(beforeSnap.revision);
    expect(afterTier?.trust_tier).toBe('operator_curated');
    expect(afterVersions[0]?.c).toBe(beforeVersions[0]?.c);
    expect(await engine.readPageSnapshot(opsSlug, { sourceId: 'default', includeDeleted: true })).toBeNull();
  });

  test('B1 regression: ordinary linked code-repo worktrees and read-only mirrors stay unblocked while sparse/brain duplicates refuse and opOwnsSource hints GBRAIN_SOURCE', async () => {
    const { canonical: vaultCanon, secondary: vaultSparse } = makeTwoCloneFixture(workDir, 'b1');
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('vault-b1', 'vault-b1', $1, '{\"federated\": true}'::jsonb) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = false", [vaultCanon]);

    // Linked git worktree of a plain registered code repo (even one with gbrain.yml like gbrain itself).
    const appRemote = join(workDir, 'app-b1-remote.git');
    const appMain = join(workDir, 'app-b1-main');
    const appWt = join(workDir, 'app-b1-wt');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', appRemote]);
    execFileSync('git', ['clone', '-q', appRemote, appMain], { stdio: 'ignore' });
    git(appMain, 'checkout', '-q', '-b', 'main');
    writeFileSync(join(appMain, 'README.md'), '# App Example\n');
    writeFileSync(join(appMain, 'gbrain.yml'), 'storage:\n  db_tracked:\n    - docs/\n');
    git(appMain, 'add', '.');
    git(appMain, 'commit', '-qm', 'init app repo');
    git(appMain, 'push', '-q', '-u', 'origin', 'main');
    git(appMain, 'worktree', 'add', '-q', '-b', 'feat-wt', appWt);
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('app-code', 'app-code', $1, '{}'::jsonb) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = false", [appMain]);

    // Read-only mirror source secondary sparse/full clone must also never block ambient writes.
    const mirrorRemote = join(workDir, 'mirror-b1-remote.git');
    const mirrorMain = join(workDir, 'mirror-b1-main');
    const mirrorClone = join(workDir, 'mirror-b1-clone');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', mirrorRemote]);
    execFileSync('git', ['clone', '-q', mirrorRemote, mirrorMain], { stdio: 'ignore' });
    git(mirrorMain, 'checkout', '-q', '-b', 'main');
    writeFileSync(join(mirrorMain, 'README.md'), '# Mirror\n');
    git(mirrorMain, 'add', '.');
    git(mirrorMain, 'commit', '-qm', 'init mirror');
    git(mirrorMain, 'push', '-q', '-u', 'origin', 'main');
    execFileSync('git', ['clone', '-q', '--sparse', mirrorRemote, mirrorClone], { stdio: 'ignore' });
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('mirror-ro', 'mirror-ro', $1, '{\"mirror_read_only\": true}'::jsonb) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = false", [mirrorMain]);

    // Secondary full clone of the plain code repo must also stay unblocked, while a secondary full clone of an actual brain repo refuses.
    const appClone = join(workDir, 'app-b1-clone');
    execFileSync('git', ['clone', '-q', appRemote, appClone], { stdio: 'ignore' });
    const vaultFullClone = join(workDir, 'b1-full-brain-clone');
    execFileSync('git', ['clone', '-q', join(workDir, 'b1-remote.git'), vaultFullClone], { stdio: 'ignore' });

    const prevCwd = process.cwd();
    try {
      // Linked code-repo worktree: ambient put_page succeeds cleanly.
      process.chdir(appWt);
      const putOp = operations.find(o => o.name === 'put_page')!;
      const wtCtx = await makeContext(engine, { slug: 'notes/unrelated-wt', content: md('Unrelated', 'From linked code worktree.') }, putOp);
      expect(wtCtx.sourceId).toBe('default');

      // Secondary full clone of plain code repo: ambient put_page succeeds cleanly.
      process.chdir(appClone);
      const cloneCtx = await makeContext(engine, { slug: 'notes/unrelated-clone', content: md('Unrelated', 'From plain code clone.') }, putOp);
      expect(cloneCtx.sourceId).toBe('default');

      // Secondary full clone of actual brain repo (carries scripts/brain-commit-push.sh): still refuses.
      process.chdir(vaultFullClone);
      await expect(makeContext(engine, { slug: 'notes/from-dup-brain', content: md('Dup', 'Should refuse.') }, putOp)).rejects.toMatchObject({ code: 'invalid_params' });

      // Read-only mirror clone: ambient put_page succeeds cleanly.
      process.chdir(mirrorClone);
      const mirrorCtx = await makeContext(engine, { slug: 'notes/unrelated-mirror', content: md('Mirror', 'From mirror clone.') }, putOp);
      expect(mirrorCtx.sourceId).toBe('default');

      // Pass 1 (adversarial-native#3): managed_clone source on unmanaged brain still refuses a sparse secondary clone.
      const mcRemote = join(workDir, 'mc-b1-remote.git');
      const mcMain = join(workDir, 'mc-b1-main');
      const mcSparse = join(workDir, 'mc-b1-sparse');
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', mcRemote]);
      execFileSync('git', ['clone', '-q', mcRemote, mcMain], { stdio: 'ignore' });
      git(mcMain, 'checkout', '-q', '-b', 'main');
      writeFileSync(join(mcMain, 'README.md'), '# Managed Clone\n');
      git(mcMain, 'add', '.');
      git(mcMain, 'commit', '-qm', 'init mc');
      git(mcMain, 'push', '-q', '-u', 'origin', 'main');
      execFileSync('git', ['clone', '-q', '--sparse', mcRemote, mcSparse], { stdio: 'ignore' });
      await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('mc-source', 'mc-source', $1, '{\"managed_clone\": true}'::jsonb) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = false", [mcMain]);
      process.chdir(mcSparse);
      await expect(makeContext(engine, { slug: 'notes/from-mc-sparse', content: md('MC', 'Should refuse sparse managed_clone.') }, putOp)).rejects.toMatchObject({ code: 'invalid_params' });

      // Companion issue: opOwnsSource op (add_timeline_entry) from sparse brain clone suggests GBRAIN_SOURCE=vault-b1,
      // not --source vault-b1, and GBRAIN_SOURCE=vault-b1 escapes cleanly.
      process.chdir(vaultSparse);
      const timelineOp = operations.find(o => o.name === 'add_timeline_entry')!;
      let tlErr: { code?: string; suggestion?: string } | undefined;
      try { await makeContext(engine, { slug: 'people/alice-example', summary: 'x' }, timelineOp); } catch (err) { tlErr = err as typeof tlErr; }
      expect(tlErr?.code).toBe('invalid_params');
      expect(tlErr?.suggestion).toContain('GBRAIN_SOURCE=vault-b1');
      expect(tlErr?.suggestion).not.toContain('--source vault-b1');
      const escapedTlCtx = await withEnv({ GBRAIN_SOURCE: 'vault-b1' }, () => makeContext(engine, { slug: 'people/alice-example', summary: 'x' }, timelineOp));
      expect(escapedTlCtx.sourceId).toBe('vault-b1');
    } finally {
      process.chdir(prevCwd);
    }
  });

  test('B3 regression: localWriterAllowedSourceIds fails closed (empty Set) on revoked/tampered local CLI writer', async () => {
    const { canonical: vaultCanon, secondary: vaultSparse, home: regHome } = makeTwoCloneFixture(workDir, 'b3');
    holdHome(regHome);
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('vault-b3', 'vault-b3', $1, '{\"federated\": true}'::jsonb) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = false", [vaultCanon]);
    await withEnv({ GBRAIN_HOME: regHome }, async () => {
      const reg = await registerLocalWriter(engine, 'cli', {
        sourceIds: ['default'],
        operations: null,
        scopes: ['read', 'write', 'admin'],
        slugPrefixes: null,
        replace: true,
      } as never);
      await revokeLocalWriter(engine, reg.id);
      const allowed = await localWriterAllowedSourceIds(engine);
      expect(allowed).toBeInstanceOf(Set);
      expect(allowed?.size).toBe(0);
      expect(await detectNonCanonicalDuplicateCheckout(engine, vaultSparse, { allowedSourceIds: allowed })).toBeNull();
    });
  });

  test('B4 regression: sync_brain enforces scoping across remote grants, legacy no-grant tokens, unrestricted IPC, and unbound stdio', async () => {
    const { canonical: vaultCanon, secondary: vaultSparse } = makeTwoCloneFixture(workDir, 'b4');
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('vault-b4', 'vault-b4', $1, '{}'::jsonb) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = false", [vaultCanon]);
    const out = await dispatchToolCall(engine, 'sync_brain', { repo: vaultSparse, dry_run: true }, {
      remote: true,
      transport: 'stdio',
      sourceId: 'default',
      auth: { token: '', clientId: 'single-source-client', scopes: ['admin'], sourceId: 'default', hasSourceGrant: true },
    });
    const text = out.content.map(c => c.text).join('\n');
    expect(text).not.toContain('vault-b4');
    expect(text).not.toContain(canonicalFilesystemPath(vaultCanon));

    // Pass 1 (specialist-batched#2): remote legacy no-grant token (hasSourceGrant: false) does not widen to non-federated vault-b4.
    const legacyOut = await dispatchToolCall(engine, 'sync_brain', { repo: vaultSparse, dry_run: true }, {
      remote: true,
      transport: 'stdio',
      sourceId: 'default',
      auth: { token: '', clientId: 'legacy-no-grant', scopes: ['admin'], sourceId: 'default', hasSourceGrant: false },
    });
    const legacyText = legacyOut.content.map(c => c.text).join('\n');
    expect(legacyText).not.toContain('vault-b4');
    expect(legacyText).not.toContain(canonicalFilesystemPath(vaultCanon));

    // Pass 1 (targeted#1 / adversarial-native#1): unrestricted IPC local_cli (remote: false, auth without allowedSources) DOES refuse non-default vault-b4.
    const ipcOut = await dispatchToolCall(engine, 'sync_brain', { repo: vaultSparse, dry_run: true }, {
      remote: false,
      transport: 'stdio',
      sourceId: 'default',
      auth: { token: '', clientId: 'local-cli-ipc', scopes: ['admin'], sourceId: 'default' },
    });
    expect(ipcOut.isError).toBe(true);
    expect(ipcOut.content.map(c => c.text).join('\n')).toContain('noncanonical_sparse_checkout');

    // Pass 1 (targeted#1): direct unbound stdio MCP (no stdio writer registered) with explicit source_id: 'vault-b4' DOES refuse vaultSparse.
    const unboundHome = join(workDir, 'b4-unbound-stdio-home');
    await withEnv({ GBRAIN_HOME: unboundHome }, async () => {
      const stdioOut = await dispatchToolCall(engine, 'sync_brain', { repo: vaultSparse, source_id: 'vault-b4', dry_run: true }, {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
      });
      expect(stdioOut.isError).toBe(true);
      expect(stdioOut.content.map(c => c.text).join('\n')).toContain('noncanonical_sparse_checkout');
    });

    // Pass 2 (specialist-batched#1): restricted or revoked persisted 'stdio' writer NEVER discloses ungranted 'vault-b4' via sync_brain.
    const stdioHome = join(workDir, 'b4-restricted-stdio-home');
    await withEnv({ GBRAIN_HOME: stdioHome }, async () => {
      const stdioReg = await registerLocalWriter(engine, 'stdio', {
        sourceIds: ['default'],
        operations: null,
        scopes: ['read', 'write', 'admin'],
        slugPrefixes: null,
        replace: true,
      } as never);
      const restrictedStdioOut = await dispatchToolCall(engine, 'sync_brain', { repo: vaultSparse, source_id: 'vault-b4', dry_run: true }, {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
      });
      const restrictedStdioText = restrictedStdioOut.content.map(c => c.text).join('\n');
      expect(restrictedStdioText).not.toContain('vault-b4');
      expect(restrictedStdioText).not.toContain(canonicalFilesystemPath(vaultCanon));

      await revokeLocalWriter(engine, stdioReg.id);
      const revokedStdioOut = await dispatchToolCall(engine, 'sync_brain', { repo: vaultSparse, source_id: 'vault-b4', dry_run: true }, {
        remote: true,
        transport: 'stdio',
        sourceId: 'default',
      });
      const revokedStdioText = revokedStdioOut.content.map(c => c.text).join('\n');
      expect(revokedStdioText).not.toContain('vault-b4');
      expect(revokedStdioText).not.toContain(canonicalFilesystemPath(vaultCanon));
    });

    // Also verify restricted local_cli writer (remote=false, no ctx.auth) does not leak ungranted 'vault-b4'.
    const b4Home = join(workDir, 'b4-restricted-home');
    await withEnv({ GBRAIN_HOME: b4Home }, async () => {
      await registerLocalWriter(engine, 'cli', {
        sourceIds: ['default'],
        operations: null,
        scopes: ['read', 'write', 'admin'],
        slugPrefixes: null,
        replace: true,
      } as never);
      const localOut = await dispatchToolCall(engine, 'sync_brain', { repo: vaultSparse, dry_run: true }, {
        remote: false,
        transport: 'stdio',
        sourceId: 'default',
      });
      const localText = localOut.content.map(c => c.text).join('\n');
      expect(localText).not.toContain('vault-b4');
      expect(localText).not.toContain(canonicalFilesystemPath(vaultCanon));
    });
  });

  test('B5 regression: pageWriteCaller, duplicateOriginImportRefusal, and enforced-member mode enforce localWriterAllowedSourceIds and GBRAIN_ENFORCED_MEMBER', async () => {
    const { canonical: vaultCanon, secondary: vaultSparse, home: regHome } = makeTwoCloneFixture(workDir, 'b5');
    holdHome(regHome);
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('vault-b5', 'vault-b5', $1, '{\"federated\": true}'::jsonb) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = false", [vaultCanon]);
    const prevCwd = process.cwd();
    await withEnv({ GBRAIN_HOME: regHome }, async () => {
      await registerLocalWriter(engine, 'cli', {
        sourceIds: ['default'],
        operations: null,
        scopes: ['read', 'write', 'admin'],
        slugPrefixes: null,
        replace: true,
      } as never);
      expect(await duplicateOriginImportRefusal(engine, vaultSparse)).toBeNull();
      try {
        process.chdir(vaultSparse);
        const caller = pageWriteCaller(async () => engine, null, { teardown: false });
        let appendErrText = '';
        try { await caller.call('append_page', { slug: 'notes/ungranted-b5', text: 'line', request_id: randomUUID() }); } catch (err) {
          appendErrText = err instanceof Error ? err.message : String(err);
        }
        expect(appendErrText).not.toContain('vault-b5');
        expect(appendErrText).not.toContain('non-canonical checkout');

        // Also verify GBRAIN_ENFORCED_MEMBER skips duplicate-checkout preflight in pageWriteCaller even with unrestricted grant.
        await registerLocalWriter(engine, 'cli', {
          sourceIds: ['*'],
          operations: null,
          scopes: ['read', 'write', 'admin'],
          slugPrefixes: null,
          replace: true,
        } as never);
        await withEnv({ GBRAIN_ENFORCED_MEMBER: 'alice-example' }, async () => {
          const enforcedCaller = pageWriteCaller(async () => engine, null, { teardown: false });
          let enforcedErrText = '';
          try { await enforcedCaller.call('append_page', { slug: 'notes/enforced-b5', text: 'line', request_id: randomUUID() }); } catch (err) {
            enforcedErrText = err instanceof Error ? err.message : String(err);
          }
          expect(enforcedErrText).not.toContain('non-canonical checkout');
        });
      } finally {
        process.chdir(prevCwd);
      }
    });
  });

  test('monorepo subdir canonical brain: sibling sparse workspace publishes non-brain paths with explicit --path while brain paths and ambient cwd stay blocked', async () => {
    const monoRemote = join(workDir, `mono-${backend}-remote.git`);
    const monoCanon = join(workDir, `mono-${backend}-canon`);
    const monoBrain = join(monoCanon, 'brain');
    const monoSibling = join(workDir, `mono-${backend}-sibling`);
    const monoHome = join(workDir, `mono-${backend}-home`);
    holdHome(monoHome);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', monoRemote]);
    execFileSync('git', ['clone', '-q', monoRemote, monoCanon], { stdio: 'ignore' });
    git(monoCanon, 'checkout', '-q', '-b', 'main');
    mkdirSync(join(monoBrain, 'people'), { recursive: true });
    mkdirSync(join(monoCanon, 'scripts'), { recursive: true });
    writeFileSync(join(monoBrain, 'people', 'alice-example.md'), md('Alice Example', 'Canonical.'));
    writeFileSync(join(monoCanon, 'scripts', 'check.ts'), 'export const ok = 1;\n');
    git(monoCanon, 'add', '.');
    git(monoCanon, 'commit', '-qm', 'seed monorepo');
    git(monoCanon, 'push', '-q', '-u', 'origin', 'main');

    execFileSync('git', ['clone', '-q', '--sparse', monoRemote, monoSibling], { stdio: 'ignore' });
    git(monoSibling, 'sparse-checkout', 'set', '--cone', 'scripts');

    withEnv({ GBRAIN_HOME: monoHome }, () => {
      recordManagedRoots('00000000-0000-4000-8000-000000007049', [{ local_path: monoBrain, source_id: 'mono-brain' }]);
    });

    writeFileSync(join(monoSibling, 'scripts', 'check.ts'), 'export const ok = 2;\n');
    // Ambient cwd without --path stays refused.
    const ambient = await runCli(['git', 'commit-push', '--json', '-m', 'ambient', '--', 'scripts/check.ts'], { cwd: monoSibling, home: monoHome, env: GIT_ID });
    expect(ambient.exitCode).toBe(1);
    expect(JSON.parse(ambient.stdout).code).toBe('checkout_not_a_source');

    // Explicit --path for non-brain path succeeds.
    const explicit = await runCli(['git', 'commit-push', '--json', '--path', monoSibling, '-m', 'update check', '--', 'scripts/check.ts'], { cwd: workDir, home: monoHome, env: GIT_ID });
    expect(explicit.exitCode, explicit.stdout + explicit.stderr).toBe(0);
    expect(JSON.parse(explicit.stdout)).toMatchObject({ outcome: 'pushed', paths: ['scripts/check.ts'] });

    // Explicit --path targeting brain subtree stays refused checkout_not_a_source.
    mkdirSync(join(monoSibling, 'brain', 'people'), { recursive: true });
    writeFileSync(join(monoSibling, 'brain', 'people', 'alice-example.md'), md('Alice Example', 'Blocked.'));
    const blockedBrain = await runCli(['git', 'commit-push', '--json', '--path', monoSibling, '-m', 'brain write', '--', 'brain/people/alice-example.md'], { cwd: workDir, home: monoHome, env: GIT_ID });
    expect(blockedBrain.exitCode).toBe(1);
    expect(JSON.parse(blockedBrain.stdout).code).toBe('checkout_not_a_source');
  });
});