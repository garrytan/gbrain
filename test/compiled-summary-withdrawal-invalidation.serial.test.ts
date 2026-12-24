/**
 * GST-5458 / sb2-01 (A1 B1 C1 D1): Owner-local compiled-summary withdrawal/purge
 * ledger, immediate local-only warnings, two-stage P0 vs hygiene doctor checks,
 * rollback-safe withdrawal invalidation hooks, and listCorePages purge overlay.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { COMPILED_BLOCK_BEGIN, COMPILED_BLOCK_END, removeCompiledBlock, runCompileContext, spliceCompiledBlock } from '../src/commands/compile-context.ts';
import {
  compiledHeaderInfo,
  compiledViewsRegistryPath,
  extractManagedBlock,
  findStaleCompiledViewsForWithdrawal,
  formatStaleCompiledViewsWarning,
  readCompiledViewsState,
  updateCompiledCoreRecord,
} from '../src/core/context/compiled-core.ts';
import {
  computeCompiledWithdrawalDigest,
  computeCoreWithdrawalDigest,
  confirmDiskLeakLocally,
  readCompiledWithdrawalDigest,
  readCoreWithdrawalDigest,
} from '../src/core/context/compiled-withdrawal-digest.ts';
import { listCorePages } from '../src/core/core-memory.ts';
import {
  recordFactWithdrawal,
  registerWithdrawalInvalidation,
  unregisterWithdrawalInvalidation,
} from '../src/core/facts/withdrawal.ts';
import { normalizeLoweredClaim } from '../src/core/facts/withdrawal-schema.ts';
import { submitForgetMutation } from '../src/core/persistence/memory-mutations.ts';
import { submitPurgeFactMutation } from '../src/core/facts/purge.ts';
import { receiptFor } from '../src/core/persistence/journal.ts';
import { operations } from '../src/core/operations.ts';
import { runForget } from '../src/commands/recall.ts';
import { runForgetPurge } from '../src/commands/forget-purge.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { compiledContextWithdrawalChecks } from '../src/commands/doctor/checks/compiled-context-withdrawal.ts';
import { coreMemoryCheck } from '../src/commands/doctor/checks/core-memory.ts';
// Capability refusal error helper matches src/core/engine-capability-refusal.ts (code: 'engine_capability_missing').
import { renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function factFingerprint(claim: string): string {
  return sha256Hex(normalizeLoweredClaim(claim.trim().toLowerCase().replace(/\s+/g, ' ')));
}

function makeFactRow(rowNum: number, claim: string, visibility: 'world' | 'private' = 'world'): ParsedFact {
  return {
    rowNum,
    claim,
    kind: 'fact',
    confidence: 0.95,
    visibility,
    notability: 'high',
    validFrom: '2026-01-01',
    source: 'test',
    active: true,
    forgotten: false,
  };
}

function factsSection(rows: ParsedFact[]): string {
  return `## Facts\n\n${renderFactsTable(rows)}\n`;
}

async function runCompile(engine: BrainEngine, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const outSpy = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write);
  const errSpy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write);
  try {
    const code = await runCompileContext(engine, args, { cwd });
    return { code, stdout, stderr };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

async function seedFact(
  engine: BrainEngine,
  opts: {
    claim: string;
    entitySlug?: string | null;
    sourceMarkdownSlug?: string | null;
    visibility?: 'world' | 'private';
    sourceId?: string;
    rowNum?: number | null;
  },
): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(
    `INSERT INTO facts (source_id, fact, kind, confidence, visibility, notability, entity_slug, source_markdown_slug, row_num, trust_tier, source)
     VALUES ($1, $2, 'fact', 0.95, $3, 'high', $4, $5, $6, 'user_confirmed', 'test')
     RETURNING id`,
    [
      opts.sourceId ?? 'default',
      opts.claim,
      opts.visibility ?? 'world',
      opts.entitySlug ?? null,
      opts.sourceMarkdownSlug ?? null,
      opts.rowNum ?? null,
    ],
  );
  return Number(row!.id);
}

function makeLocalCtx(engine: BrainEngine, kind: TestBackend, sourceId = 'default') {
  return {
    engine,
    config: { engine: kind },
    remote: false,
    dryRun: false,
    sourceId,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

function makeRemoteCtx(engine: BrainEngine, kind: TestBackend, sourceId = 'default', remote: boolean | undefined = true) {
  return {
    engine,
    config: { engine: kind },
    ...(remote === undefined ? {} : { remote }),
    dryRun: false,
    sourceId,
    grantedWriteSource: sourceId,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

for (const kind of testBackends()) describe(`sb2-01 compiled summary withdrawal ledger & doctor verification (${kind})`, () => {
  let engine: BrainEngine;
  let closeEngine: (() => Promise<void>) | undefined;
  let fakeHome: string;
  let cwd: string;
  let prevHome: string | undefined;
  let prevGbrainHome: string | undefined;

  const localCtx = (e: BrainEngine, sourceId = 'default') => makeLocalCtx(e, kind, sourceId);
  const remoteCtx = (e: BrainEngine, sourceId = 'default', remote: boolean | undefined = true) => makeRemoteCtx(e, kind, sourceId, remote);

  beforeAll(async () => {
    if (kind === 'postgres') {
      ({ engine, close: closeEngine } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    } else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      closeEngine = () => lite.disconnect();
    }
    await engine.setConfig('memory.core.enabled', 'true');
  }, 120_000);

  beforeEach(() => {
    prevHome = process.env.HOME;
    prevGbrainHome = process.env.GBRAIN_HOME;
    fakeHome = mkdtempSync(join(tmpdir(), 'gbrain-sb201-home-'));
    cwd = mkdtempSync(join(tmpdir(), 'gbrain-sb201-cwd-'));
    process.env.HOME = fakeHome;
    process.env.GBRAIN_HOME = fakeHome;
    mkdirSync(join(fakeHome, '.gbrain'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd });
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevGbrainHome === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = prevGbrainHome;
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  afterAll(async () => {
    await closeEngine?.();
  });

  async function resetBrainTables(targetEngine: BrainEngine = engine): Promise<void> {
    await targetEngine.executeRaw('DELETE FROM fact_withdrawals');
    await targetEngine.executeRaw('DELETE FROM fact_purges');
    await targetEngine.executeRaw('DELETE FROM facts');
    await targetEngine.executeRaw('DELETE FROM pages');
  }

  test('digest determinism: UTF-8 byte order (COLLATE "C") + #11132 seeded hash preservation', async () => {
    await resetBrainTables();
    const seededHash = 'legacy-seeded-hash-11132-uppercase-Z';
    const secondHash = 'legacy-seeded-hash-11132-lowercase-a';
    await engine.executeRaw(
      `INSERT INTO fact_withdrawals (source_id, subject, visibility, fact_hash, withdrawn_at)
       VALUES ('default', 'people/alice-example', 'world', $1, now()),
              ('default', 'people/alice-example', 'world', $2, now())`,
      [secondHash, seededHash],
    );
    const dbDigest = await readCompiledWithdrawalDigest(engine, [{ source_id: 'default', slug: 'people/alice-example' }]);
    const memDigest = computeCompiledWithdrawalDigest([
      { kind: 'w', source_id: 'default', subject: 'people/alice-example', fact_hash: secondHash },
      { kind: 'w', source_id: 'default', subject: 'people/alice-example', fact_hash: seededHash },
    ]);
    expect(dbDigest).toBe(memDigest);
    // Changing order in memory yields identical digest because UTF-8 byte order sorts 'Z' (0x5A) before 'a' (0x61).
    const reversedMemDigest = computeCompiledWithdrawalDigest([
      { kind: 'w', source_id: 'default', subject: 'people/alice-example', fact_hash: seededHash },
      { kind: 'w', source_id: 'default', subject: 'people/alice-example', fact_hash: secondHash },
    ]);
    expect(reversedMemDigest).toBe(dbDigest);
  });

  test('A1: header stays byte-stable (no withdrawal_fp in header), registry is 0600, --stdout/--check/hermes--check have zero side effects', async () => {
    await resetBrainTables();
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: `# Core Profile\n\n${factsSection([makeFactRow(1, 'Alice prefers concise written summaries')])}`,
      frontmatter: { always_load: true },
    });

    // --stdout does not create registry
    const stdoutRes = await runCompile(engine, ['--target', 'claude-code', '--include-core', '--stdout'], cwd);
    expect(stdoutRes.code).toBe(0);
    expect(stdoutRes.stdout).not.toContain('withdrawal_fp');
    expect(existsSync(compiledViewsRegistryPath())).toBe(false);

    // hermes --check does not create registry or touch .git/info/exclude
    const excludePath = join(cwd, '.git', 'info', 'exclude');
    const excludeBefore = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    const hermesCheck = await runCompile(engine, ['--target', 'hermes', '--include-core', '--check'], cwd);
    expect(hermesCheck.code).toBe(1);
    expect(existsSync(compiledViewsRegistryPath())).toBe(false);
    expect(existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '').toBe(excludeBefore);

    // Pre-create permissive 0644 registry; real write must enforce 0600
    writeFileSync(compiledViewsRegistryPath(), JSON.stringify({ schema_version: 2, files: [] }), { mode: 0o644 });
    chmodSync(compiledViewsRegistryPath(), 0o644);
    const writeRes = await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd);
    expect(writeRes.code).toBe(0);

    const outPath = resolve(cwd, '.claude', 'gbrain-context.md');
    const writtenText = readFileSync(outPath, 'utf8');
    expect(writtenText).toBe(stdoutRes.stdout);
    expect(compiledHeaderInfo(writtenText)?.target).toBe('claude-code');
    expect(statSync(compiledViewsRegistryPath()).mode & 0o777).toBe(0o600);

    const regState = readCompiledViewsState();
    expect(regState.ok).toBe(true);
    if (regState.ok) {
      expect(regState.files).toHaveLength(1);
      expect(regState.files[0]!.withdrawal_fp).toMatch(/^sha256:[0-9a-f]{16}$/);
      expect(regState.files[0]!.rendered_refs?.some(r => r.slug === 'concepts/core-profile')).toBe(true);
    }

    // --check --json reports match when unchanged, then stale_reason='content' on content-only edit
    const checkMatch = await runCompile(engine, ['--target', 'claude-code', '--include-core', '--check', '--json'], cwd);
    expect(checkMatch.code).toBe(0);
    expect(JSON.parse(checkMatch.stdout).check).toBe('match');

    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: `# Core Profile\n\n${factsSection([
        makeFactRow(1, 'Alice prefers concise written summaries'),
        makeFactRow(2, 'Alice works in Pacific time'),
      ])}`,
      frontmatter: { always_load: true },
    });
    const checkContent = await runCompile(engine, ['--target', 'claude-code', '--include-core', '--check', '--json'], cwd);
    expect(checkContent.code).toBe(1);
    const contentEnv = JSON.parse(checkContent.stdout);
    expect(contentEnv.check).toBe('diff');
    expect(contentEnv.stale_reason).toBe('content');
  });

  test('B1 & C1: core world forget warns locally, never discloses to remote callers, triggers P0 doctor fail without echoing claim, and clears on refresh', async () => {
    await resetBrainTables();
    const claim = 'Alice holds secret project codename Zephyr-941';
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: `# Core Profile\n\n${factsSection([makeFactRow(1, claim)])}`,
      frontmatter: { always_load: true },
    });
    const factId = await seedFact(engine, {
      claim,
      entitySlug: 'concepts/core-profile',
      sourceMarkdownSlug: 'concepts/core-profile',
      visibility: 'world',
      rowNum: 1,
    });

    // Compile to claude-code (core) and verify doctor is clean before forget
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    const outPath = resolve(cwd, '.claude', 'gbrain-context.md');
    const beforeDisk = readFileSync(outPath, 'utf8');
    const cleanDoc = await compiledContextWithdrawalChecks(engine);
    expect(cleanDoc.stale.status).toBe('ok');
    expect(cleanDoc.hygiene.status).toBe('ok');

    // Local forget returns stale_compiled_views and does NOT mutate the compiled file on disk
    const forgetOut = await submitForgetMutation(localCtx(engine), 'forget', { id: String(factId), reason: 'retracted' });
    expect(Array.isArray(forgetOut.stale_compiled_views)).toBe(true);
    const staleList = forgetOut.stale_compiled_views as Array<{ path: string; command: string; cwd: string }>;
    expect(staleList.some(s => s.path === outPath)).toBe(true);
    expect(staleList[0]!.command).toContain('gbrain compile-context');
    // Internal _affected_withdrawal must never leak into public response or write_request
    expect('_affected_withdrawal' in forgetOut).toBe(false);
    expect('_affected_withdrawal' in ((forgetOut.write_request as Record<string, unknown>) ?? {})).toBe(false);
    // Compiled file on disk was NOT overwritten automatically
    expect(readFileSync(outPath, 'utf8')).toBe(beforeDisk);

    // --check --json now reports stale_reason='withdrawal'
    const checkWithdrawal = await runCompile(engine, ['--target', 'claude-code', '--include-core', '--check', '--json'], cwd);
    expect(checkWithdrawal.code).toBe(1);
    expect(JSON.parse(checkWithdrawal.stdout).stale_reason).toBe('withdrawal');

    // Doctor detects confirmed P0 fail on compiled_context_withdrawal_stale and NEVER echoes the sensitive claim text
    const staleDoc = await compiledContextWithdrawalChecks(engine);
    expect(staleDoc.stale.status).toBe('fail');
    expect(staleDoc.hygiene.status).toBe('ok');
    expect(staleDoc.stale.message).toContain(outPath);
    expect(staleDoc.stale.message).not.toContain('Zephyr-941');
    expect(JSON.stringify(staleDoc.stale.details)).not.toContain('Zephyr-941');
    // Fix must be read-only (--check)
    expect((staleDoc.stale.fix as { argv?: string[] } | undefined)?.argv).toContain('--check');

    // Refreshing clears P0 back to ok
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    const afterRefresh = await compiledContextWithdrawalChecks(engine);
    expect(afterRefresh.stale.status).toBe('ok');
    expect(afterRefresh.hygiene.status).toBe('ok');
  });

  test('B1: remote MCP forget (remote=true AND omitted remote fail-closed) never exposes stale_compiled_views or _affected_withdrawal', async () => {
    await resetBrainTables();
    const claimA = 'Acme Q3 revenue forecast is confidential alpha';
    const claimB = 'Acme Q4 hiring plan is confidential beta';
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: `# Core Profile\n\n${factsSection([makeFactRow(1, claimA), makeFactRow(2, claimB)])}`,
      frontmatter: { always_load: true },
    });
    const idA = await seedFact(engine, { claim: claimA, entitySlug: 'concepts/core-profile', sourceMarkdownSlug: 'concepts/core-profile', rowNum: 1 });
    const idB = await seedFact(engine, { claim: claimB, entitySlug: 'concepts/core-profile', sourceMarkdownSlug: 'concepts/core-profile', rowNum: 2 });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);

    const forgetOp = operations.find(o => o.name === 'forget')!;
    const resTrue = await forgetOp.handler(remoteCtx(engine, 'default', true) as never, { fact_id: String(idA) }) as Record<string, unknown>;
    expect('stale_compiled_views' in resTrue).toBe(false);
    expect('_affected_withdrawal' in resTrue).toBe(false);
    expect(JSON.stringify(resTrue)).not.toContain(cwd);

    // Omitted remote fails closed (remote !== false)
    const resUnset = await forgetOp.handler(remoteCtx(engine, 'default', undefined) as never, { fact_id: String(idB) }) as Record<string, unknown>;
    expect('stale_compiled_views' in resUnset).toBe(false);
    expect('_affected_withdrawal' in resUnset).toBe(false);
    expect(JSON.stringify(resUnset)).not.toContain(cwd);

    // receiptFor strips _affected_withdrawal unconditionally even if present on a stored row
    const stripped = receiptFor({
      id: '00000000-0000-0000-0000-000000000001',
      request_id: '00000000-0000-0000-0000-000000000001',
      client_request_id: null,
      principal_kind: 'local_cli',
      principal_id: 'owner',
      operation: 'forget',
      source_id: 'default',
      source_incarnation: '00000000-0000-0000-0000-000000000002',
      page_id: null,
      slug: 'concepts/core-profile',
      worktree_id: null,
      topology_generation: null,
      digest: 'd',
      intent: {},
      authority: {},
      state: 'committed',
      outcome: { id: '1', expired: true, _affected_withdrawal: { subject: '*', visibility: 'world', pages: [] } },
      error_code: null,
      error_message: null,
      error_detail: null,
      blocked_reason: null,
      compacted: false,
      created_at: new Date(),
      updated_at: new Date(),
      completed_at: new Date(),
      sequence: '1',
      recovery: null,
      claim_expires_at: null,
      deferred_refresh_id: null,
      deferred_import_from: null,
    } as never);
    expect('_affected_withdrawal' in stripped).toBe(false);
    expect('_affected_withdrawal' in ((stripped.outcome as Record<string, unknown>) ?? {})).toBe(false);
  });

  test('B1 & C1: local forget --purge warns (not on --dry-run), doctor confirms P0 via purge tombstone hash, and listCorePages overlays purge-only rows', async () => {
    await resetBrainTables();
    const claim = 'Alice secret clearance token Omega-772';
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: `# Core Profile\n\n${factsSection([makeFactRow(1, claim)])}`,
      frontmatter: { always_load: true },
    });
    const factId = await seedFact(engine, {
      claim,
      entitySlug: 'concepts/core-profile',
      sourceMarkdownSlug: 'concepts/core-profile',
      visibility: 'world',
      rowNum: 1,
    });

    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    const outPath = resolve(cwd, '.claude', 'gbrain-context.md');

    // Dry run never returns stale_compiled_views
    const dry = await submitPurgeFactMutation(localCtx(engine), { id: factId, dry_run: true });
    expect('stale_compiled_views' in dry).toBe(false);

    // Real purge deletes the fact row, inserts fact_purges tombstone, and warns locally
    const purged = await submitPurgeFactMutation(localCtx(engine), {
      id: factId,
      confirm: dry.confirm_token,
      expected_revision: dry.expected_revision,
      request_id: dry.request_id,
    });
    expect(purged.state).toBe('committed');
    expect(Array.isArray(purged.stale_compiled_views)).toBe(true);
    expect((purged.stale_compiled_views as Array<{ path: string }>).some(s => s.path === outPath)).toBe(true);

    // Confirm facts row is physically gone from facts table while fact_purges tombstone remains
    const remainingFacts = await engine.executeRaw('SELECT id FROM facts WHERE id = $1', [factId]);
    expect(remainingFacts).toHaveLength(0);

    // Doctor still confirms P0 via fence_hash against fact_purges and NEVER echoes Omega-772
    const doc = await compiledContextWithdrawalChecks(engine);
    expect(doc.stale.status).toBe('fail');
    expect(doc.stale.message).not.toContain('Omega-772');
    expect(JSON.stringify(doc.stale.details)).not.toContain('Omega-772');
    expect((doc.stale.details?.confirmed as Array<{ confirmation: string }>)[0]?.confirmation).toBe('fence_hash');

    // D1: listCorePages overlays purge-only rows (even if page body on disk/DB still carried raw fence row)
    await engine.executeRaw(
      `UPDATE pages SET compiled_truth = $1 WHERE source_id = 'default' AND slug = 'concepts/core-profile'`,
      [`# Core Profile\n\n${factsSection([makeFactRow(1, claim)])}`],
    );
    const corePages = await listCorePages(engine, { sourceIds: ['default'] });
    expect(corePages).toHaveLength(1);
    expect(corePages[0]!.compiled_truth).not.toContain('Omega-772');
  });

  test('C1: non-core synopsis leak (forget AND forget --purge) and fence-on-another-page leak all confirm as P0', async () => {
    await resetBrainTables();
    const synopsisClaim = 'Acme-example plans a Q3 pivot to hardware widgets';
    await engine.putPage('people/alice-example', {
      type: 'person',
      title: 'Alice Example',
      compiled_truth: `# Alice Example\n\n${synopsisClaim}\n`,
    });
    const aliceFactId = await seedFact(engine, {
      claim: synopsisClaim,
      entitySlug: 'people/alice-example',
      sourceMarkdownSlug: 'people/alice-example',
      visibility: 'world',
    });

    // Compile non-core summary (no --include-core!) -> tracked in v2 registry!
    expect((await runCompile(engine, ['--target', 'claude-code'], cwd)).code).toBe(0);
    const nonCorePath = resolve(cwd, '.claude', 'gbrain-context.md');
    expect(readFileSync(nonCorePath, 'utf8')).toContain(synopsisClaim);

    // Forget Alice's world fact AND remove it from page body so fresh compile drops it
    await submitForgetMutation(localCtx(engine), 'forget', { id: String(aliceFactId) });
    await engine.putPage('people/alice-example', {
      type: 'person',
      title: 'Alice Example',
      compiled_truth: '# Alice Example\n\nSoftware engineer based in Austin.\n',
    });
    const docForget = await compiledContextWithdrawalChecks(engine);
    expect(docForget.stale.status).toBe('fail');
    expect((docForget.stale.details?.confirmed as Array<{ confirmation: string }>)[0]?.confirmation).toBe('withdrawn_text');

    // Now test non-core purge tombstone confirmation (no facts row remaining!)
    await resetBrainTables();
    const purgeSynopsis = 'Beta-example signed an exclusive partnership deal';
    await engine.putPage('people/bob-example', {
      type: 'person',
      title: 'Bob Example',
      compiled_truth: `# Bob Example\n\n${purgeSynopsis}\n`,
    });
    expect((await runCompile(engine, ['--target', 'claude-code'], cwd)).code).toBe(0);
    // Insert world purge tombstone directly and update page body (simulating purge removal)
    await engine.executeRaw(
      `INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, actor)
       VALUES ('default', 'world', 'people/bob-example', $1, 'local_cli:owner')`,
      [factFingerprint(purgeSynopsis)],
    );
    await engine.putPage('people/bob-example', {
      type: 'person',
      title: 'Bob Example',
      compiled_truth: '# Bob Example\n\nProduct designer.\n',
    });
    const docPurge = await compiledContextWithdrawalChecks(engine);
    expect(docPurge.stale.status).toBe('fail');
    expect((docPurge.stale.details?.confirmed as Array<{ confirmation: string }>)[0]?.confirmation).toBe('removed_line_hash');

    // Fence-on-another-page leak: claim about people/carol-example lives in core page concepts/team-notes
    await resetBrainTables();
    const crossClaim = 'Carol-example negotiated the buyout clause Delta-88';
    await engine.putPage('concepts/team-notes', {
      type: 'note',
      title: 'Team Notes',
      compiled_truth: `# Team Notes\n\n${factsSection([makeFactRow(1, crossClaim)])}`,
      frontmatter: { always_load: true },
    });
    const carolFactId = await seedFact(engine, {
      claim: crossClaim,
      entitySlug: 'people/carol-example',
      sourceMarkdownSlug: 'concepts/team-notes',
      visibility: 'world',
      rowNum: 1,
    });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    // Forgetting Carol's fact records subject='people/carol-example' (NOT in rendered_refs ['concepts/team-notes']),
    // and striking Carol's row on concepts/team-notes bumps its knowledge_revision while withdrawal_fp over
    // rendered_refs stays unchanged -> caught by Stage-1 revDrifted + Stage-2 extraSourceIds!
    const fpBeforeCross = await readCompiledWithdrawalDigest(engine, [{ source_id: 'default', slug: 'concepts/team-notes' }]);
    await submitForgetMutation(localCtx(engine), 'forget', { id: String(carolFactId) });
    await engine.putPage('concepts/team-notes', {
      type: 'note',
      title: 'Team Notes',
      compiled_truth: '# Team Notes\n\nNo active clauses.\n',
      frontmatter: { always_load: true },
    });
    const fpAfterCross = await readCompiledWithdrawalDigest(engine, [{ source_id: 'default', slug: 'concepts/team-notes' }]);
    expect(fpAfterCross).toBe(fpBeforeCross);
    const docCross = await compiledContextWithdrawalChecks(engine);
    expect(docCross.stale.status).toBe('fail');
    expect((docCross.stale.details?.confirmed as Array<{ confirmation: string }>)[0]?.confirmation).toBe('fence_hash');
  });

  test('C1: zero false P0s on remember, supersession, unrelated-page forget, private forget, and prose-only drift (hygiene only)', async () => {
    await resetBrainTables();
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: `# Core Profile\n\n${factsSection([makeFactRow(1, 'Alice likes dark mode')])}`,
      frontmatter: { always_load: true },
    });
    await engine.putPage('people/unrelated-example', {
      type: 'person',
      title: 'Unrelated Example',
      compiled_truth: `# Unrelated Example\n\n${factsSection([makeFactRow(1, 'Unrelated claim Gamma-1')])}`,
    });
    const privId = await seedFact(engine, {
      claim: 'Private personal diary note 44',
      entitySlug: 'concepts/core-profile',
      sourceMarkdownSlug: 'concepts/core-profile',
      visibility: 'private',
    });
    const unrelatedId = await seedFact(engine, {
      claim: 'Unrelated claim Gamma-1',
      entitySlug: 'people/unrelated-example',
      sourceMarkdownSlug: 'people/unrelated-example',
      visibility: 'world',
    });

    // Compile codex-global (core-only; rendered_refs contains ONLY concepts/core-profile)
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(fakeHome, '.codex');
    try {
      expect((await runCompile(engine, ['--target', 'codex-global'], cwd)).code).toBe(0);

      // 1. Remembering a new fact -> no P0, no hygiene
      await seedFact(engine, { claim: 'New unrelated fact', entitySlug: 'concepts/core-profile', visibility: 'world' });
      let doc = await compiledContextWithdrawalChecks(engine);
      expect(doc.stale.status).toBe('ok');
      expect(doc.hygiene.status).toBe('ok');

      // 2. Expiring/superseding a fact (no withdrawal row) -> no P0, no hygiene
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE fact = 'New unrelated fact'`);
      doc = await compiledContextWithdrawalChecks(engine);
      expect(doc.stale.status).toBe('ok');
      expect(doc.hygiene.status).toBe('ok');

      // 3. Forgetting an unrelated page's world fact -> no P0, no hygiene
      await submitForgetMutation(localCtx(engine), 'forget', { id: String(unrelatedId) });
      doc = await compiledContextWithdrawalChecks(engine);
      expect(doc.stale.status).toBe('ok');
      expect(doc.hygiene.status).toBe('ok');

      // 4. Forgetting a private fact -> no local warning, no P0, no hygiene
      const privOut = await submitForgetMutation(localCtx(engine), 'forget', { id: String(privId) });
      expect('stale_compiled_views' in privOut).toBe(false);
      doc = await compiledContextWithdrawalChecks(engine);
      expect(doc.stale.status).toBe('ok');
      expect(doc.hygiene.status).toBe('ok');

      // 5. Prose-only unconfirmed drift (a withdrawal occurred on core-profile for a claim NOT rendered on disk, AND unrelated text changed) -> hygiene warn ONLY, NEVER P0
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, subject, visibility, fact_hash, withdrawn_at)
         VALUES ('default', 'concepts/core-profile', 'world', $1, now())`,
        [sha256Hex('some paraphrased claim never rendered verbatim')],
      );
      await engine.putPage('concepts/core-profile', {
        type: 'note',
        title: 'Core Profile',
        compiled_truth: `# Core Profile\n\nUpdated prose paragraph.\n\n${factsSection([makeFactRow(1, 'Alice likes dark mode')])}`,
        frontmatter: { always_load: true },
      });
      doc = await compiledContextWithdrawalChecks(engine);
      expect(doc.stale.status).toBe('ok');
      expect(doc.hygiene.status).toBe('warn');
      expect((doc.hygiene.details?.issues as Array<{ kind: string }>)[0]?.kind).toBe('possible_withdrawal_drift');
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  test('C1: cross-machine direct-SQL withdrawal, multi-brain brain_ref isolation, and 0-DB-query empty registry', async () => {
    await resetBrainTables();

    // 0 DB queries when registry is empty
    const rawSpy = spyOn(engine, 'executeRaw');
    try {
      const emptyDoc = await compiledContextWithdrawalChecks(engine);
      expect(emptyDoc.stale.status).toBe('ok');
      expect(emptyDoc.hygiene.status).toBe('ok');
      expect(rawSpy).not.toHaveBeenCalled();
    } finally {
      rawSpy.mockRestore();
    }

    // Cross-machine direct-SQL withdrawal still triggers P0
    const claim = 'Direct SQL withdrawal secret Sigma-55';
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: `# Core Profile\n\n${factsSection([makeFactRow(1, claim)])}`,
      frontmatter: { always_load: true },
    });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    await engine.executeRaw(
      `INSERT INTO fact_withdrawals (source_id, subject, visibility, fact_hash, withdrawn_at)
       VALUES ('default', 'concepts/core-profile', 'world', $1, now())`,
      [factFingerprint(claim)],
    );
    const directDoc = await compiledContextWithdrawalChecks(engine);
    expect(directDoc.stale.status).toBe('fail');

    // Multi-brain brain_ref isolation: open a second distinct brain against the SAME HOME registry
    let engineB: BrainEngine;
    let closeB: () => Promise<void>;
    if (kind === 'postgres') {
      ({ engine: engineB, close: closeB } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    } else {
      const liteB = new PGLiteEngine();
      await liteB.connect({});
      await liteB.initSchema();
      engineB = liteB;
      closeB = () => liteB.disconnect();
    }
    try {
      await engineB.setConfig('memory.core.enabled', 'true');
      const docB = await compiledContextWithdrawalChecks(engineB);
      expect(docB.stale.status).toBe('ok');
      expect(docB.hygiene.status).toBe('ok');
      expect(docB.stale.details?.checked).toBe(0);

      // core_memory check on Brain B also ignores Brain A's tracked compiled file
      const coreB = await coreMemoryCheck(engineB);
      expect(coreB.status).toBe('ok');

      // findStaleCompiledViewsForWithdrawal on Brain B ignores Brain A's tracked file
      const staleB = await findStaleCompiledViewsForWithdrawal(engineB, {
        sourceId: 'default',
        subject: '*',
        visibility: 'world',
        pages: ['concepts/core-profile'],
      });
      expect(staleB).toEqual([]);

      // Pass-2 #1: running refresh with Brain A's absolute --out from another workspace with Brain B MUST refuse
      // so Brain B cannot overwrite Brain A's tracked summary file.
      const cwdB = mkdtempSync(join(tmpdir(), 'gbrain-sb201-wsb-'));
      try {
        const outA = join(cwd, '.claude', 'gbrain-context.md');
        const beforeA = readFileSync(outA, 'utf8');
        const crossWrite = await runCompile(engineB, ['--target', 'claude-code', '--out', outA], cwdB);
        expect(crossWrite.code).toBe(2);
        expect(readFileSync(outA, 'utf8')).toBe(beforeA);
        // Same workspace (e.g. --brain / GBRAIN_DATABASE_URL switch in same cwd): MUST ALSO refuse!
        const crossWriteSameCwd = await runCompile(engineB, ['--target', 'claude-code'], cwd);
        expect(crossWriteSameCwd.code).toBe(2);
        expect(readFileSync(outA, 'utf8')).toBe(beforeA);
      } finally {
        rmSync(cwdB, { recursive: true, force: true });
      }
    } finally {
      await closeB();
    }
  });

  test('C1: hygiene-only warnings for legacy v1 record, corrupt registry, symlink, oversized file, damaged AGENTS.md markers, and capability refusal', async () => {
    await resetBrainTables();
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: '# Core Profile\n\nHello world.\n',
      frontmatter: { always_load: true },
    });

    // 1. Corrupt registry -> 0 DB queries, stale=warn(health='unknown'), hygiene=warn(registry_corrupt), never fail
    writeFileSync(compiledViewsRegistryPath(), '{ broken json !!!', { mode: 0o600 });
    const rawSpy = spyOn(engine, 'executeRaw');
    try {
      const corruptDoc = await compiledContextWithdrawalChecks(engine);
      expect(corruptDoc.stale.status).toBe('warn');
      expect(corruptDoc.stale.details?.health).toBe('unknown');
      expect(corruptDoc.stale.fix_unavailable_reason).toBe('check_errored');
      expect(corruptDoc.hygiene.status).toBe('warn');
      expect((corruptDoc.hygiene.details?.issues as Array<{ kind: string }>)[0]?.kind).toBe('registry_corrupt');
      expect(rawSpy).not.toHaveBeenCalled();
    } finally {
      rawSpy.mockRestore();
    }

    // 2. Legacy v1 record (no withdrawal_fp / rendered_refs) -> stale=warn(health='unknown'), hygiene=warn(legacy_record), never P0 fail
    const legacyFile = join(cwd, 'legacy-context.md');
    writeFileSync(legacyFile, '<!-- gbrain:compiled-context digest=sha256:0000 target=claude-code budget=4000 core_revision=abc -->\n');
    writeFileSync(
      compiledViewsRegistryPath(),
      JSON.stringify({
        files: [{ path: legacyFile, target: 'claude-code', source_id: 'default', revision: 'abc', command: 'gbrain compile-context --target claude-code --include-core', compiled_at: '2026-01-01T00:00:00Z' }],
      }),
      { mode: 0o600 },
    );
    const legacyDoc = await compiledContextWithdrawalChecks(engine);
    expect(legacyDoc.stale.status).toBe('warn');
    expect(legacyDoc.stale.details?.health).toBe('unknown');
    expect(legacyDoc.hygiene.status).toBe('warn');
    expect((legacyDoc.hygiene.details?.issues as Array<{ kind: string }>)[0]?.kind).toBe('legacy_record');

    // 3. Symlink, oversized (>4 MiB), and damaged AGENTS.md markers -> all hygiene=warn, stale=ok
    const realTarget = join(cwd, 'real.md');
    const symPath = join(cwd, 'sym.md');
    writeFileSync(realTarget, 'hello');
    symlinkSync(realTarget, symPath);

    const bigPath = join(cwd, 'big.md');
    writeFileSync(bigPath, Buffer.alloc(4 * 1024 * 1024 + 1024, 0x61));

    const damagedPath = join(cwd, 'AGENTS.md');
    writeFileSync(damagedPath, `# Notes\n${COMPILED_BLOCK_BEGIN}\norphan block without end\n`);

    writeFileSync(
      compiledViewsRegistryPath(),
      JSON.stringify({
        schema_version: 2,
        files: [
          { schema_version: 2, path: symPath, target: 'claude-code', brain_ref: null, source_id: 'default', source_incarnation: null, revision: null, withdrawal_fp: 'sha256:00', rendered_refs: [], refresh_argv: ['gbrain', 'compile-context', '--target', 'claude-code'], cwd, command: 'gbrain compile-context --target claude-code', compiled_at: '2026-01-01T00:00:00Z' },
          { schema_version: 2, path: bigPath, target: 'claude-code', brain_ref: null, source_id: 'default', source_incarnation: null, revision: null, withdrawal_fp: 'sha256:00', rendered_refs: [], refresh_argv: ['gbrain', 'compile-context', '--target', 'claude-code'], cwd, command: 'gbrain compile-context --target claude-code', compiled_at: '2026-01-01T00:00:00Z' },
          { schema_version: 2, path: damagedPath, target: 'codex', brain_ref: null, source_id: 'default', source_incarnation: null, revision: null, withdrawal_fp: 'sha256:00', rendered_refs: [], refresh_argv: ['gbrain', 'compile-context', '--target', 'codex'], cwd, command: 'gbrain compile-context --target codex', compiled_at: '2026-01-01T00:00:00Z' },
        ],
      }),
      { mode: 0o600 },
    );
    const edgeDoc = await compiledContextWithdrawalChecks(engine);
    expect(edgeDoc.stale.status).toBe('warn');
    expect(edgeDoc.stale.details?.health).toBe('unknown');
    expect(edgeDoc.stale.details?.unverified).toBe(3);
    expect(edgeDoc.hygiene.status).toBe('warn');
    const kinds = (edgeDoc.hygiene.details?.issues as Array<{ kind: string }>).map(i => i.kind).sort();
    expect(kinds).toEqual(['damaged_markers', 'oversized', 'symlink']);

    // 4. Engine capability refusal -> stale=warn(health='unknown'), hygiene=warn(engine_unsupported, health='unknown')
    const capabilityRefusal = () => Object.assign(new Error('rust engine does not implement raw SQL'), { code: 'engine_capability_missing' });
    const fakeUnsupportedEngine = {
      readPersistenceBrainId: async () => { throw capabilityRefusal(); },
      executeRaw: async () => { throw capabilityRefusal(); },
    } as unknown as BrainEngine;
    const capDoc = await compiledContextWithdrawalChecks(fakeUnsupportedEngine);
    expect(capDoc.stale.status).toBe('warn');
    expect(capDoc.stale.details?.health).toBe('unknown');
    expect(capDoc.hygiene.status).toBe('warn');
    expect(capDoc.hygiene.details?.health).toBe('unknown');
    expect((capDoc.hygiene.details?.issues as Array<{ kind: string }>)[0]?.kind).toBe('engine_unsupported');
  });

  test('registerWithdrawalInvalidation rolls back transaction on throw and unregisterWithdrawalInvalidation detaches cleanly', async () => {
    await resetBrainTables();
    const claim = 'Transactional rollback test claim Kappa-9';
    const factId = await seedFact(engine, {
      claim,
      entitySlug: 'people/alice-example',
      visibility: 'world',
    });

    let calls = 0;
    const throwingHook = async () => {
      calls++;
      throw new Error('simulated invalidation failure');
    };
    registerWithdrawalInvalidation(throwingHook);
    try {
      await expect(recordFactWithdrawal(engine, factId, 'default', false)).rejects.toThrow('simulated invalidation failure');
      expect(calls).toBe(1);
      // Verify the withdrawal transaction rolled back completely
      const rows = await engine.executeRaw('SELECT 1 FROM fact_withdrawals');
      expect(rows).toHaveLength(0);
    } finally {
      unregisterWithdrawalInvalidation(throwingHook);
    }

    // After unregister, the hook no longer runs and withdrawal succeeds
    const commitMeta: { subject?: string; visibility?: string } = {};
    const commit = await recordFactWithdrawal(engine, factId, 'default', false, { commitMeta });
    expect(commit).toEqual({ withdrawn: true, pages: commit.pages });
    expect(commitMeta.subject).toBe('people/alice-example');
    expect(commitMeta.visibility).toBe('world');
    expect(calls).toBe(1);
  });

  test('B1: CLI stderr formatting caps at 3 paths with overflow notice and runForget/runForgetPurge print it in human mode only', async () => {
    const sample = [
      { path: '/a/1.md', command: 'gbrain compile-context --target claude-code', cwd: '/a' },
      { path: '/a/2.md', command: 'gbrain compile-context --target codex', cwd: '/a' },
      { path: '/a/3.md', command: 'gbrain compile-context --target openclaw', cwd: '/a' },
      { path: '/a/4.md', command: 'gbrain compile-context --target hermes', cwd: '/a' },
      { path: '/a/5.md', command: 'gbrain compile-context --target codex-global', cwd: '/a' },
    ];
    const formatted = formatStaleCompiledViewsWarning(sample);
    expect(formatted).toContain('/a/1.md');
    expect(formatted).toContain('/a/3.md');
    expect(formatted).not.toContain('/a/4.md');
    expect(formatted).toContain('... and 2 more saved summary files (run gbrain doctor)');

    // End-to-end CLI runForget human stderr warning vs --json clean stdout
    await resetBrainTables();
    const claim = 'CLI stderr warning claim Lambda-12';
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: `# Core Profile\n\n${factsSection([makeFactRow(1, claim)])}`,
      frontmatter: { always_load: true },
    });
    const factId = await seedFact(engine, {
      claim,
      entitySlug: 'concepts/core-profile',
      sourceMarkdownSlug: 'concepts/core-profile',
      visibility: 'world',
      rowNum: 1,
    });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    const outPath = resolve(cwd, '.claude', 'gbrain-context.md');

    let stdout = '';
    let stderr = '';
    const outSpy = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write);
    const errSpy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stderr.write);
    try {
      await runForget(engine, [String(factId)]);
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
    expect(stdout).toContain(`Forgot fact id=${factId}`);
    expect(stderr).toContain(outPath);
    expect(stderr).toContain('gbrain compile-context');

    // End-to-end CLI runForgetPurge human stderr warning
    const claim2 = 'CLI purge stderr warning claim Mu-34';
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: `# Core Profile\n\n${factsSection([makeFactRow(2, claim2)])}`,
      frontmatter: { always_load: true },
    });
    const factId2 = await seedFact(engine, {
      claim: claim2,
      entitySlug: 'concepts/core-profile',
      sourceMarkdownSlug: 'concepts/core-profile',
      visibility: 'world',
      rowNum: 2,
    });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    let purgeOut = '';
    let purgeErr = '';
    const pOutSpy = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      purgeOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write);
    const pErrSpy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      purgeErr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stderr.write);
    try {
      const reqId = '11111111-2222-4333-8444-555555555555';
      await runForgetPurge(engine, [String(factId2), '--purge', '--dry-run', '--json'], { interactive: () => false });
      const { expected_revision } = JSON.parse(purgeOut) as { expected_revision: string };
      purgeOut = '';
      await runForgetPurge(engine, [String(factId2), '--purge', '--yes', '--request-id', reqId, '--expected-revision', expected_revision], { interactive: () => false });
    } finally {
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
      pOutSpy.mockRestore();
      pErrSpy.mockRestore();
    }
    expect(purgeOut.length).toBeGreaterThan(0);
    expect(purgeErr).toContain(outPath);
    expect(purgeErr).toContain('gbrain compile-context');
  });

  test('Pass-1 review pins: restored old file (block_sha256), per-record error isolation, verbatim prose (disk===live), subject scoping, corrupt/lock preservation, cwd-bound refresh, and ordinary edit stale_reason', async () => {
    await resetBrainTables();
    const secretClaim = 'Alice restored-from-git codename Borealis-91';
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: `# Core Profile\n\n${factsSection([makeFactRow(1, secretClaim)])}`,
      frontmatter: { always_load: true },
    });
    const factId = await seedFact(engine, {
      claim: secretClaim,
      entitySlug: 'concepts/core-profile',
      sourceMarkdownSlug: 'concepts/core-profile',
      visibility: 'world',
      rowNum: 1,
    });

    // Compile in cwd -> refresh_argv binds absolute --out and --source from any cwd
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    const outPath = resolve(cwd, '.claude', 'gbrain-context.md');
    const preForgetBytes = readFileSync(outPath, 'utf8');
    const regAfterCompile = readCompiledViewsState();
    expect(regAfterCompile.ok).toBe(true);
    if (regAfterCompile.ok) {
      expect(regAfterCompile.files[0]!.refresh_argv).toContain('--out');
      expect(regAfterCompile.files[0]!.refresh_argv).toContain(outPath);
      expect(regAfterCompile.files[0]!.refresh_argv).toContain('--source');
      expect(regAfterCompile.files[0]!.block_sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    }

    // Forget -> refresh -> doctor is clean
    await submitForgetMutation(localCtx(engine), 'forget', { id: String(factId) });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    expect((await compiledContextWithdrawalChecks(engine)).stale.status).toBe('ok');

    // Ordinary edit after historical withdrawal reports stale_reason='content', NOT 'withdrawal'
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile Updated Title',
      compiled_truth: `# Core Profile Updated Title\n\n${factsSection([makeFactRow(1, secretClaim)])}`,
      frontmatter: { always_load: true },
    });
    const checkAfterEdit = await runCompile(engine, ['--target', 'claude-code', '--include-core', '--check', '--json'], cwd);
    expect(checkAfterEdit.code).toBe(1);
    expect(JSON.parse(checkAfterEdit.stdout).stale_reason).toBe('content');
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);

    // 1. Restoring an older compiled file (e.g. from Git checkout) MUST still fail P0 via block_sha256 mismatch
    writeFileSync(outPath, preForgetBytes);
    const restoredDoc = await compiledContextWithdrawalChecks(engine);
    expect(restoredDoc.stale.status).toBe('fail');
    expect((restoredDoc.stale.details?.confirmed as Array<{ path: string; cwd?: string }>)[0]?.path).toBe(outPath);
    expect((restoredDoc.stale.details?.confirmed as Array<{ cwd?: string }>)[0]?.cwd).toBe(cwd);

    // 2. Per-record error isolation: adding a second drifted record whose workspace fails sensitivity config load
    //    must NOT discard record 1's confirmed P0 fail!
    const badCwd = mkdtempSync(join(tmpdir(), 'gbrain-sb201-badws-'));
    try {
      const badFile = join(badCwd, '.claude', 'gbrain-context.md');
      mkdirSync(join(badCwd, '.claude'), { recursive: true });
      writeFileSync(badFile, '<!-- gbrain:compiled-context digest=sha256:0000 target=claude-code budget=4000 -->\nold\n');
      mkdirSync(join(badCwd, '.gbrain'), { recursive: true });
      writeFileSync(join(badCwd, '.gbrain', 'sensitivity.json'), '{ invalid json');
      const curState = readCompiledViewsState();
      if (curState.ok) {
        writeFileSync(
          compiledViewsRegistryPath(),
          JSON.stringify({
            schema_version: 2,
            files: [
              ...curState.files,
              {
                schema_version: 2,
                path: badFile,
                target: 'claude-code',
                brain_ref: curState.files[0]!.brain_ref,
                source_id: 'default',
                source_incarnation: null,
                revision: null,
                withdrawal_fp: 'sha256:abcdef0123456789',
                block_sha256: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
                rendered_refs: [{ source_id: 'default', slug: 'concepts/core-profile', revision: null }],
                refresh_argv: ['gbrain', 'compile-context', '--target', 'claude-code', '--source', 'default', '--out', badFile],
                cwd: badCwd,
                command: `gbrain compile-context --target claude-code --source default --out ${badFile}`,
                compiled_at: new Date().toISOString(),
              },
            ],
          }),
          { mode: 0o600 },
        );
      }
      const isolatedDoc = await compiledContextWithdrawalChecks(engine);
      expect(isolatedDoc.stale.status).toBe('fail');
      expect((isolatedDoc.stale.details?.confirmed as Array<{ path: string }>).some(c => c.path === outPath)).toBe(true);
    } finally {
      rmSync(badCwd, { recursive: true, force: true });
    }

    // 3a. Replaying saved refresh_argv (--out /abs/default/path) with --check exits 0 (canonicalized header)
    rmSync(compiledViewsRegistryPath(), { force: true });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    const cleanReg = readCompiledViewsState();
    expect(cleanReg.ok).toBe(true);
    if (cleanReg.ok) {
      const savedArgv = cleanReg.files[0]!.refresh_argv!;
      expect((await runCompile(engine, [...savedArgv.slice(2), '--check'], cwd)).code).toBe(0);
    }

    // 3b. Verbatim freeform prose (disk === live): honest boundary — refreshing cannot remove hand-written
    //     prose from the source note, so doctor does NOT emit a contradictory "refresh to clear" P0 alarm.
    await resetBrainTables();
    rmSync(compiledViewsRegistryPath(), { force: true });
    const proseClaim = 'Alice still-in-prose-synopsis codename Vega-42';
    await engine.putPage('people/alice-example', {
      type: 'person',
      title: 'Alice Example',
      compiled_truth: `# Alice Example\n\n${proseClaim}\n`,
    });
    const proseFactId = await seedFact(engine, {
      claim: proseClaim,
      entitySlug: 'people/alice-example',
      sourceMarkdownSlug: 'people/alice-example',
      visibility: 'world',
    });
    expect((await runCompile(engine, ['--target', 'claude-code'], cwd)).code).toBe(0);
    await submitForgetMutation(localCtx(engine), 'forget', { id: String(proseFactId) });
    const sameAsLiveDoc = await compiledContextWithdrawalChecks(engine);
    expect(sameAsLiveDoc.stale.status).toBe('ok');

    // 3c. Restored old compiled file AFTER the rendered page is deleted (replacement rendered_refs: []):
    //     block_sha256 mismatch + source fallback MUST still catch the restored withdrawn fact as P0!
    await resetBrainTables();
    rmSync(compiledViewsRegistryPath(), { force: true });
    const deletedClaim = 'Alice deleted-page-restore codename Orion-77';
    await engine.putPage('concepts/ephemeral-core', {
      type: 'note',
      title: 'Ephemeral Core',
      compiled_truth: `# Ephemeral Core\n\n${factsSection([makeFactRow(1, deletedClaim)])}`,
      frontmatter: { always_load: true },
    });
    const delFactId = await seedFact(engine, {
      claim: deletedClaim,
      entitySlug: 'concepts/ephemeral-core',
      sourceMarkdownSlug: 'concepts/ephemeral-core',
      visibility: 'world',
      rowNum: 1,
    });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    const oldBytesBeforeDelete = readFileSync(outPath, 'utf8');
    await submitForgetMutation(localCtx(engine), 'forget', { id: String(delFactId) });
    await engine.deletePage('concepts/ephemeral-core');
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    writeFileSync(outPath, oldBytesBeforeDelete);
    const afterDeleteRestoreDoc = await compiledContextWithdrawalChecks(engine);
    expect(afterDeleteRestoreDoc.stale.status).toBe('fail');

    // 3d. Multi-subject live exclusion in the SAME file: Alice and Bob BOTH rendered with identical claim;
    //     forgetting Alice's fact and refreshing keeps Bob's active claim -> ZERO false P0!
    await resetBrainTables();
    rmSync(compiledViewsRegistryPath(), { force: true });
    const sharedBothClaim = 'Prefers oolong tea at 3pm';
    await engine.putPage('concepts/alice-core', {
      type: 'note',
      title: 'Alice Core',
      compiled_truth: `# Alice Core\n\n${factsSection([makeFactRow(1, sharedBothClaim)])}`,
      frontmatter: { always_load: true },
    });
    await engine.putPage('concepts/bob-core', {
      type: 'note',
      title: 'Bob Core',
      compiled_truth: `# Bob Core\n\n${factsSection([makeFactRow(1, sharedBothClaim)])}`,
      frontmatter: { always_load: true },
    });
    const aliceOolongId = await seedFact(engine, {
      claim: sharedBothClaim,
      entitySlug: 'concepts/alice-core',
      sourceMarkdownSlug: 'concepts/alice-core',
      visibility: 'world',
      rowNum: 1,
    });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    await submitForgetMutation(localCtx(engine), 'forget', { id: String(aliceOolongId) });
    // Before refresh: disk has 2 copies, live has 1 -> confirmed P0!
    expect((await compiledContextWithdrawalChecks(engine)).stale.status).toBe('fail');
    // After refresh: Bob's active copy stays on disk and in live -> clean!
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    expect((await compiledContextWithdrawalChecks(engine)).stale.status).toBe('ok');

    // 3e. Carried-entity withdrawal on --check --json reports stale_reason='withdrawal'
    await resetBrainTables();
    rmSync(compiledViewsRegistryPath(), { force: true });
    const carriedClaim = 'Carol prefers sunset walks codename Dusk-19';
    await engine.putPage('concepts/team-notes', {
      type: 'note',
      title: 'Team Notes',
      compiled_truth: `# Team Notes\n\n${factsSection([makeFactRow(1, carriedClaim)])}`,
      frontmatter: { always_load: true },
    });
    const carolCarriedId = await seedFact(engine, {
      claim: carriedClaim,
      entitySlug: 'people/carol-example',
      sourceMarkdownSlug: 'concepts/team-notes',
      visibility: 'world',
      rowNum: 1,
    });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core'], cwd)).code).toBe(0);
    await submitForgetMutation(localCtx(engine), 'forget', { id: String(carolCarriedId) });
    await engine.putPage('concepts/team-notes', {
      type: 'note',
      title: 'Team Notes',
      compiled_truth: '# Team Notes\n\nNo active clauses.\n',
      frontmatter: { always_load: true },
    });
    const carriedCheck = await runCompile(engine, ['--target', 'claude-code', '--include-core', '--check', '--json'], cwd);
    expect(carriedCheck.code).toBe(1);
    expect(JSON.parse(carriedCheck.stdout).stale_reason).toBe('withdrawal');

    // 4. Subject scoping: forgetting entity A's "Prefers green tea" must NOT flag entity B's compiled view as P0
    await resetBrainTables();
    rmSync(compiledViewsRegistryPath(), { force: true });
    const sharedClaim = 'Prefers green tea in the afternoon';
    await engine.putPage('people/alice-example', {
      type: 'person',
      title: 'Alice Example',
      compiled_truth: `# Alice Example\n\n${factsSection([makeFactRow(1, sharedClaim)])}`,
    });
    await engine.putPage('concepts/bob-core', {
      type: 'note',
      title: 'Bob Core',
      compiled_truth: `# Bob Core\n\n${factsSection([makeFactRow(1, sharedClaim)])}`,
      frontmatter: { always_load: true },
    });
    const aliceTeaId = await seedFact(engine, {
      claim: sharedClaim,
      entitySlug: 'people/alice-example',
      sourceMarkdownSlug: 'people/alice-example',
      visibility: 'world',
      rowNum: 1,
    });
    const prevCodex = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(fakeHome, '.codex');
    try {
      // codex-global compiles ONLY concepts/bob-core (NOT people/alice-example!)
      expect((await runCompile(engine, ['--target', 'codex-global'], cwd)).code).toBe(0);
      await submitForgetMutation(localCtx(engine), 'forget', { id: String(aliceTeaId) });
      // Edit Bob's page removing the line (bumping Bob's revision -> revDrifted=true!)
      await engine.putPage('concepts/bob-core', {
        type: 'note',
        title: 'Bob Core',
        compiled_truth: '# Bob Core\n\nPrefers sparkling water.\n',
        frontmatter: { always_load: true },
      });
      const scopedDoc = await compiledContextWithdrawalChecks(engine);
      expect(scopedDoc.stale.status).toBe('ok');
    } finally {
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
    }

    // 5. Corrupt registry is quarantined (bytes preserved at *.corrupt-<ts>) AND tracking recovers cleanly
    writeFileSync(compiledViewsRegistryPath(), '{corrupt-preserve-me', { mode: 0o600 });
    const corruptUpsert = updateCompiledCoreRecord(join(cwd, 'other.md'), {
      target: 'claude-code',
      brain_ref: null,
      source_id: 'default',
      source_incarnation: null,
      revision: null,
      withdrawal_fp: 'sha256:abcdef0123456789',
      block_sha256: 'sha256:00',
      rendered_refs: [],
      refresh_argv: ['gbrain', 'compile-context', '--target', 'claude-code'],
      cwd,
      command: 'gbrain compile-context --target claude-code',
    });
    expect(corruptUpsert.ok).toBe(true);
    if (corruptUpsert.ok) {
      expect(corruptUpsert.quarantined).toBeDefined();
      expect(readFileSync(corruptUpsert.quarantined!, 'utf8')).toBe('{corrupt-preserve-me');
      rmSync(corruptUpsert.quarantined!, { force: true });
    }
    const recoveredState = readCompiledViewsState();
    expect(recoveredState.ok && recoveredState.files.length).toBe(1);
  });

  test('Pass-3 approved pins: SQL core digest parity, dangling lock symlink, CRLF markers, Signal-C disk>live, non-default relative --out header, and post-snapshot AGENTS.md write read', async () => {
    await resetBrainTables();
    rmSync(compiledViewsRegistryPath(), { force: true });

    // 1. SQL-aggregated readCoreWithdrawalDigest matches JS computeCoreWithdrawalDigest byte-for-byte
    //    across empty table, ASCII, Unicode, punctuation, and #11132 legacy hashes on BOTH PGLite and Postgres 16.
    expect(await readCoreWithdrawalDigest(engine, ['default'])).toBe(computeCoreWithdrawalDigest([]));
    await engine.executeRaw(
      `INSERT INTO fact_withdrawals(source_id, subject, visibility, fact_hash, withdrawn_at)
       VALUES ('default', 'people/alice-example', 'world', 'legacy-11132-hash-alpha', now()),
              ('default', '*', 'world', 'café-hash-beta-ü', now())`,
    );
    await engine.executeRaw(
      `INSERT INTO fact_purges(source_id, subject, visibility, fact_hash, actor)
       VALUES ('default', 'concepts/z-core', 'world', 'purge-hash-gamma', 'local_cli:owner')`,
    );
    const sqlDigest = await readCoreWithdrawalDigest(engine, ['default']);
    const jsDigest = computeCoreWithdrawalDigest([
      { kind: 'w', source_id: 'default', subject: 'people/alice-example', fact_hash: 'legacy-11132-hash-alpha' },
      { kind: 'w', source_id: 'default', subject: '*', fact_hash: 'café-hash-beta-ü' },
      { kind: 'p', source_id: 'default', subject: 'concepts/z-core', fact_hash: 'purge-hash-gamma' },
    ]);
    expect(sqlDigest).toBe(jsDigest);

    // 2. Dangling registry lock symlink is cleaned up immediately (never spins past deadline)
    const lockPath = `${compiledViewsRegistryPath()}.lock`;
    mkdirSync(dirname(lockPath), { recursive: true });
    symlinkSync('/nonexistent-gbrain-dangling-lock-target', lockPath);
    const lockRes = updateCompiledCoreRecord(join(cwd, 'lock-test.md'), {
      target: 'claude-code',
      brain_ref: null,
      source_id: 'default',
      source_incarnation: null,
      revision: null,
      withdrawal_fp: 'sha256:abcdef0123456789',
      block_sha256: 'sha256:00',
      rendered_refs: [],
      refresh_argv: ['gbrain', 'compile-context', '--target', 'claude-code'],
      cwd,
      command: 'gbrain compile-context --target claude-code',
    });
    expect(lockRes.ok).toBe(true);
    expect(existsSync(lockPath)).toBe(false);

    // 3. CRLF AGENTS.md markers extract, splice, remove cleanly
    const crlfDoc = `# Repo Rules\r\n${COMPILED_BLOCK_BEGIN}\r\nline-1\r\n${COMPILED_BLOCK_END}\r\n# Footer\r\n`;
    const extracted = extractManagedBlock(crlfDoc);
    expect(extracted.ok).toBe(true);
    if (extracted.ok) expect(extracted.block).toBe('line-1\n');
    const spliced = spliceCompiledBlock(crlfDoc, 'line-2\n');
    expect(spliced).toContain('line-2');
    expect(spliced).not.toContain('line-1');
    expect(spliced.split(COMPILED_BLOCK_BEGIN).length).toBe(2);
    const removed = removeCompiledBlock(crlfDoc);
    expect(removed).not.toContain(COMPILED_BLOCK_BEGIN);
    expect(removed).toContain('# Repo Rules');
    expect(removed).toContain('# Footer');

    // 4. Signal-C disk > live occurrence guard
    const sigClaim = 'Secret Signal-C candidate Omega-12';
    const sigHash = factFingerprint(sigClaim);
    expect(
      confirmDiskLeakLocally(`- Alice: ${sigClaim}\n`, `- Bob: ${sigClaim}\n`, new Set([sigHash]), []),
    ).toBeNull();
    expect(
      confirmDiskLeakLocally(`${sigClaim}\n`, `Note: ${sigClaim}\n`, new Set([sigHash]), []),
    ).toBeNull();
    expect((await runCompile(engine, ['--target', 'claude-code', '--out', ''], cwd)).code).toBe(2);
    expect(
      confirmDiskLeakLocally(`- Alice: ${sigClaim}\n`, '- Alice: Other\n', new Set([sigHash]), [])?.confirmation,
    ).toBe('removed_line_hash');

    // 5. Non-default relative --out header canonicalizes identically to refresh_argv replay (--check exits 0)
    await resetBrainTables();
    rmSync(compiledViewsRegistryPath(), { force: true });
    await engine.putPage('concepts/core-profile', {
      type: 'note',
      title: 'Core Profile',
      compiled_truth: '# Core Profile\n\nAlways loaded note.\n',
      frontmatter: { always_load: true },
    });
    expect((await runCompile(engine, ['--target', 'claude-code', '--include-core', '--out', 'custom/summary.md'], cwd)).code).toBe(0);
    const relState = readCompiledViewsState();
    expect(relState.ok).toBe(true);
    if (relState.ok) {
      const savedArgv = relState.files[0]!.refresh_argv!;
      expect((await runCompile(engine, [...savedArgv.slice(2), '--check'], cwd)).code).toBe(0);
    }

    // 6. Write-mode reads AGENTS.md AFTER the DB snapshot transaction commits so edits saved during compile survive
    const agentsPath = join(cwd, 'AGENTS.md');
    writeFileSync(agentsPath, '# Hand-written before compile\n');
    const origTx = engine.transaction.bind(engine);
    const txSpy = spyOn(engine, 'transaction').mockImplementation(async (fn) => {
      const res = await origTx(fn);
      writeFileSync(agentsPath, '# Hand-written before compile\n# Saved during DB compile\n');
      return res;
    });
    try {
      expect((await runCompile(engine, ['--target', 'codex'], cwd)).code).toBe(0);
      const finalAgents = readFileSync(agentsPath, 'utf8');
      expect(finalAgents).toContain('# Saved during DB compile');
      expect(finalAgents).toContain(COMPILED_BLOCK_BEGIN);
    } finally {
      txSpy.mockRestore();
    }
  });
});
