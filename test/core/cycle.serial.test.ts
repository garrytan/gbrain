/**
 * Unit tests for src/core/cycle.ts — runCycle primitive.
 *
 * Tests use mock.module to replace each phase's library function with
 * deterministic stubs. Zero fixtures, zero DB, zero network. Covers
 * the dryRun × phases × lock_held × engine-null matrix.
 *
 * The lock primitives are tested against an in-memory PGLite engine
 * so they exercise real SQL paths.
 */

import { describe, test, expect, mock, beforeEach, beforeAll, afterAll, afterEach } from 'bun:test';
import { existsSync, unlinkSync } from 'fs';

// ─── Mocks ──────────────────────────────────────────────────────────
// Track what each phase was called with so tests can assert.

let lintCalls: Array<{ target: string; fix: boolean; dryRun: boolean | undefined }> = [];
let backlinksCalls: Array<{ action: string; dir: string; dryRun: boolean | undefined }> = [];
let syncCalls: Array<{ dryRun: boolean | undefined; noPull: boolean | undefined; noExtract: boolean | undefined; sourceId: string | undefined }> = [];
let extractCalls: Array<{ mode: string; dir: string; slugs: string[] | undefined }> = [];
let embedCalls: Array<{ stale: boolean | undefined; dryRun: boolean | undefined }> = [];
// #4599: per-test overrides spread onto the mock's EmbedResult (e.g. reason: 'stall_timeout').
let embedResultOverride: Record<string, unknown> = {};
let orphansCalls: number = 0;
let orphansOpts: Array<{ sourceId?: string } | undefined> = [];
let schemaSuggestOpts: Array<{ sourceId?: string; dryRun?: boolean } | undefined> = [];

// Mock lint
mock.module('../../src/commands/lint.ts', () => ({
  runLintCore: async (opts: any) => {
    lintCalls.push({ target: opts.target, fix: opts.fix, dryRun: opts.dryRun });
    return { total_issues: 2, total_fixed: opts.dryRun ? 0 : 2, pages_scanned: 5 };
  },
}));

// Mock backlinks
mock.module('../../src/commands/backlinks.ts', () => ({
  runBacklinksCore: async (opts: any) => {
    backlinksCalls.push({ action: opts.action, dir: opts.dir, dryRun: opts.dryRun });
    return { action: opts.action, gaps_found: 3, fixed: opts.dryRun ? 0 : 3, pages_affected: 2, dryRun: !!opts.dryRun };
  },
  // keep other exports present so import doesn't error
  extractEntityRefs: () => [],
  extractPageTitle: () => '',
  hasBacklink: () => false,
  buildBacklinkEntry: () => '',
  findBacklinkGaps: () => [],
  fixBacklinkGaps: async () => ({ fixed: 0, skipped: [] }),
  runBacklinks: async () => {},
}));

// Mock sync
mock.module('../../src/commands/sync.ts', () => ({
  performSync: async (_engine: any, opts: any) => {
    syncCalls.push({ dryRun: opts.dryRun, noPull: opts.noPull, noExtract: opts.noExtract, sourceId: opts.sourceId });
    return {
      status: opts.dryRun ? 'dry_run' : 'synced',
      fromCommit: 'abcd',
      toCommit: 'efgh',
      added: opts.dryRun ? 0 : 4,
      modified: opts.dryRun ? 0 : 2,
      deleted: 0,
      renamed: 0,
      chunksCreated: opts.dryRun ? 0 : 10,
      embedded: 0,
      pagesAffected: opts.dryRun ? [] : ['a', 'b'],
    };
  },
  runSync: async () => {},
  buildSyncManifest: () => ({ added: [], modified: [], deleted: [], renamed: [] }),
  isSyncable: () => true,
  pathToSlug: (s: string) => s,
}));

// Mock extract
mock.module('../../src/commands/extract.ts', () => ({
  runExtractCore: async (_engine: any, opts: any) => {
    extractCalls.push({ mode: opts.mode, dir: opts.dir, slugs: opts.slugs });
    return { links_created: 7, timeline_entries_created: 3, pages_processed: opts.slugs?.length ?? 5 };
  },
  walkMarkdownFiles: () => [],
  extractMarkdownLinks: () => [],
  resolveSlug: () => null,
}));

// Mock embed
mock.module('../../src/commands/embed.ts', () => ({
  runEmbedCore: async (_engine: any, opts: any) => {
    embedCalls.push({ stale: opts.stale, dryRun: opts.dryRun });
    return {
      embedded: opts.dryRun ? 0 : 8,
      skipped: 2,
      would_embed: opts.dryRun ? 8 : 0,
      total_chunks: 10,
      pages_processed: 3,
      dryRun: !!opts.dryRun,
      ...embedResultOverride,
    };
  },
  runEmbed: async () => {},
}));

// Mock orphans
mock.module('../../src/commands/orphans.ts', () => ({
  findOrphans: async (_engine: any, opts?: { sourceId?: string }) => {
    orphansCalls++;
    orphansOpts.push(opts);
    return {
      orphans: [],
      total_orphans: 1,
      total_linkable: 20,
      total_pages: 20,
      excluded: 0,
    };
  },
  queryOrphanPages: async () => [],
  shouldExclude: () => false,
  deriveDomain: () => 'root',
  formatOrphansText: () => '',
}));

// Mock schema-suggest
mock.module('../../src/core/cycle/schema-suggest.ts', () => ({
  runSchemaSuggestPhase: async (_engine: any, opts?: { sourceId?: string; dryRun?: boolean }) => {
    schemaSuggestOpts.push(opts);
    return { suggestions_emitted: 0, source_id: opts?.sourceId ?? 'default', skipped: false };
  },
}));

// Import after mocks.
const { runCycle, ALL_PHASES } = await import('../../src/core/cycle.ts');
const { PGLiteEngine } = await import('../../src/core/pglite-engine.ts');

// Shared PGLite engine per describe block. Each block does its own
// beforeAll/afterAll (below). `truncateCycleLocks` clears the cycle
// lock row between tests so state doesn't leak across assertions.
async function truncateCycleLocks(engine: InstanceType<typeof PGLiteEngine>) {
  await (sharedEngine as any).db.query('DELETE FROM gbrain_cycle_locks');
}

// One shared PGLite engine for the whole file. Creating a fresh engine
// per describe (15 migrations each) was causing the parallel test suite
// to hit beforeAll timeouts. truncateCycleLocks between tests keeps
// state clean.
let sharedEngine: InstanceType<typeof PGLiteEngine>;

beforeAll(async () => {
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({});
  await sharedEngine.initSchema();
}, 60_000); // OAuth v25 + full migration chain needs breathing room

afterAll(async () => {
  if (sharedEngine) await sharedEngine.disconnect();
}, 60_000);

beforeEach(() => {
  lintCalls = [];
  backlinksCalls = [];
  syncCalls = [];
  extractCalls = [];
  embedCalls = [];
  embedResultOverride = {};
  orphansCalls = 0;
  orphansOpts = [];
  schemaSuggestOpts = [];
});

// ─── dryRun propagation (regression guards) ────────────────────────

describe('runCycle — dryRun propagates to every phase', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
  });

  test('dryRun:true reaches lint, backlinks, sync, embed', async () => {
    await runCycle(sharedEngine,{ brainDir: '/tmp/brain', dryRun: true });

    expect(lintCalls.at(-1)?.dryRun).toBe(true);
    expect(backlinksCalls.at(-1)?.dryRun).toBe(true);
    expect(syncCalls.at(-1)?.dryRun).toBe(true);
    expect(embedCalls.at(-1)?.dryRun).toBe(true);
  });

  test('dryRun:false does not let maintenance append generated backlinks to tracked pages', async () => {
    await runCycle(sharedEngine,{ brainDir: '/tmp/brain', dryRun: false });

    expect(lintCalls.at(-1)?.dryRun).toBe(false);
    // Maintenance should audit backlink gaps but not run the legacy fixer that
    // appends "Referenced in" timeline entries into entity pages. The graph
    // extractor/auto-link path is the canonical link store; filesystem backlink
    // fixes are still available through `gbrain check-backlinks fix` when a
    // human explicitly asks for them.
    expect(backlinksCalls.at(-1)?.action).toBe('check');
    expect(backlinksCalls.at(-1)?.dryRun).toBe(false);
    expect(syncCalls.at(-1)?.dryRun).toBe(false);
    expect(embedCalls.at(-1)?.dryRun).toBe(false);
  });

  test('dryRun skips extract phase (no dry-run support)', async () => {
    const report = await runCycle(sharedEngine,{ brainDir: '/tmp/brain', dryRun: true });
    expect(extractCalls.length).toBe(0);
    const extractPhase = report.phases.find(p => p.phase === 'extract');
    expect(extractPhase?.status).toBe('skipped');
    expect(extractPhase?.details.reason).toBe('no_dry_run_support');
  });

  test('dryRun skips the calibration trio — no LLM calls, no take_proposals/grade/profile writes (#4823)', async () => {
    const report = await runCycle(sharedEngine,{ brainDir: '/tmp/brain', dryRun: true });
    for (const name of ['propose_takes', 'grade_takes', 'calibration_profile'] as const) {
      const phase = report.phases.find(p => p.phase === name);
      expect(phase?.status).toBe('skipped');
      expect(phase?.details.reason).toBe('no_dry_run_support');
    }
  });
});

// ─── Phase selection ──────────────────────────────────────────────

describe('runCycle — phase selection', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
  });

  test('default: all 6 phases run in order', async () => {
    const report = await runCycle(sharedEngine,{ brainDir: '/tmp/brain' });
    expect(report.phases.map(p => p.phase)).toEqual(ALL_PHASES);
  });

  test('--phase lint only runs lint', async () => {
    const report = await runCycle(sharedEngine,{ brainDir: '/tmp/brain', phases: ['lint'] });
    expect(report.phases.map(p => p.phase)).toEqual(['lint']);
    expect(lintCalls.length).toBe(1);
    expect(backlinksCalls.length).toBe(0);
    expect(syncCalls.length).toBe(0);
  });

  test('--phase orphans only runs orphans', async () => {
    await runCycle(sharedEngine,{ brainDir: '/tmp/brain', phases: ['orphans'] });
    expect(orphansCalls).toBe(1);
    expect(syncCalls.length).toBe(0);
  });

  test('--phase orphans preserves explicit source scope', async () => {
    await runCycle(sharedEngine, { brainDir: '/tmp/brain', phases: ['orphans'], sourceId: 'source-a' });
    expect(orphansOpts.at(-1)).toEqual({ sourceId: 'source-a' });
  });

  test('fence_repair runs right after sync; a dry run previews the fences kind and a real run applies it (#6188)', async () => {
    const dry = await runCycle(sharedEngine, { brainDir: '/tmp/brain', dryRun: true });
    const names = dry.phases.map(p => p.phase);
    expect(names.indexOf('fence_repair')).toBe(names.indexOf('sync') + 1);
    expect(dry.phases.find(p => p.phase === 'fence_repair')?.details.mode).toBe('dry_run');
    await truncateCycleLocks(sharedEngine);
    const live = await runCycle(sharedEngine, { brainDir: '/tmp/brain', phases: ['fence_repair'] });
    expect(live.phases).toHaveLength(1);
    expect(live.phases[0]).toMatchObject({ phase: 'fence_repair', status: 'ok', details: { mode: 'apply' } });
  });
});

// ─── Lock-skip for non-DB-write phase selections ──────────────────

describe('runCycle — cycle lock acquire/release semantics', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
  });

  test('phases: [orphans] (read-only) skips the lock entirely', async () => {
    // We can tell the lock wasn't acquired because the lock table is
    // never written to. Seeding a stale holder and verifying it survives
    // the run would also work, but a simpler assertion: no rows ever
    // existed for a read-only-only selection.
    await runCycle(sharedEngine,{ brainDir: '/tmp/brain', phases: ['orphans'] });
    const { rows } = await (sharedEngine as any).db.query('SELECT COUNT(*)::int AS n FROM gbrain_cycle_locks');
    expect(rows[0].n).toBe(0);
  });

  test('phases including lint DOES acquire + release (table empty after run)', async () => {
    await runCycle(sharedEngine,{ brainDir: '/tmp/brain', phases: ['lint'] });
    // Lock is released in finally, so no rows survive the run.
    const { rows } = await (sharedEngine as any).db.query('SELECT COUNT(*)::int AS n FROM gbrain_cycle_locks');
    expect(rows[0].n).toBe(0);
  });

  test('phases including sync DOES acquire + release the lock', async () => {
    await runCycle(sharedEngine,{ brainDir: '/tmp/brain', phases: ['sync'] });
    const { rows } = await (sharedEngine as any).db.query('SELECT COUNT(*)::int AS n FROM gbrain_cycle_locks');
    expect(rows[0].n).toBe(0);
  });

  test('phases: [fence_repair] holds the cycle lock while it writes (#6188)', async () => {
    let held = -1;
    await runCycle(sharedEngine, { brainDir: '/tmp/brain', phases: ['fence_repair'], yieldBetweenPhases: async () => {
      const { rows } = await (sharedEngine as any).db.query(`SELECT COUNT(*)::int AS n FROM gbrain_cycle_locks WHERE id = 'gbrain-cycle'`);
      held = rows[0].n;
    } });
    expect(held).toBe(1);
  });
});

// ─── Lock held by another live holder ──────────────────────────────

describe('runCycle — cycle_already_running skip', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
  });

  test('returns status=skipped when lock is held by live pid in the future', async () => {
    // Seed a lock row that looks live (far-future TTL, different PID).
    await (sharedEngine as any).db.query(
      `INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at)
       VALUES ('gbrain-cycle', 99999, 'other-host', NOW(), NOW() + INTERVAL '1 hour')`
    );

    const report = await runCycle(sharedEngine,{ brainDir: '/tmp/brain' });

    expect(report.status).toBe('skipped');
    expect(report.reason).toBe('cycle_already_running');
    expect(report.phases.length).toBe(0);
    // None of the phase runners were called.
    expect(lintCalls.length).toBe(0);
    expect(syncCalls.length).toBe(0);
  });

  test('TTL-expired lock is auto-claimed (crashed holder)', async () => {
    // Seed a lock row that looks stale (TTL already past).
    await (sharedEngine as any).db.query(
      `INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at)
       VALUES ('gbrain-cycle', 99999, 'crashed-host', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '1 hour')`
    );

    const report = await runCycle(sharedEngine,{ brainDir: '/tmp/brain' });

    expect(report.status).not.toBe('skipped');
    expect(syncCalls.length).toBe(1); // cycle ran
  });

  test('a held cycle lock expires 5 minutes out (crash recovery window)', async () => {
    let ttlSeconds: number | null = null;
    await runCycle(sharedEngine, {
      brainDir: '/tmp/brain',
      phases: ['lint'],
      yieldBetweenPhases: async () => {
        const { rows } = await (sharedEngine as any).db.query(
          `SELECT EXTRACT(EPOCH FROM (ttl_expires_at - NOW()))::float AS s FROM gbrain_cycle_locks WHERE id = 'gbrain-cycle'`,
        );
        ttlSeconds = rows[0]?.s ?? null;
      },
    });
    expect(ttlSeconds).not.toBeNull();
    expect(ttlSeconds!).toBeGreaterThan(4 * 60);
    expect(ttlSeconds!).toBeLessThanOrEqual(5 * 60);
  });
});

// ─── Engine null path ─────────────────────────────────────────────

describe('runCycle — engine = null (filesystem-only mode)', () => {
  // Resolve the lock path the way production does (gbrainPath honors
  // GBRAIN_HOME — which the test preload points at per-run scratch). The
  // old homedir()-based literal wrote lock files into the operator's REAL
  // ~/.gbrain and stopped matching the code's path once tests were
  // home-isolated.
  const { gbrainPath } = require('../../src/core/config.ts') as typeof import('../../src/core/config.ts');
  const lockFile = gbrainPath('cycle.lock');

  afterEach(() => {
    if (existsSync(lockFile)) { try { unlinkSync(lockFile); } catch { /* */ } }
  });

  test('filesystem phases still run when engine is null', async () => {
    const report = await runCycle(null, { brainDir: '/tmp/brain' });

    // Lint and backlinks ran.
    expect(lintCalls.length).toBe(1);
    expect(backlinksCalls.length).toBe(1);
    // DB phases skipped with reason:no_database.
    const syncPhase = report.phases.find(p => p.phase === 'sync');
    expect(syncPhase?.status).toBe('skipped');
    expect(syncPhase?.details.reason).toBe('no_database');
    const embedPhase = report.phases.find(p => p.phase === 'embed');
    expect(embedPhase?.status).toBe('skipped');
    expect(report.phases.find(p => p.phase === 'fence_repair')?.details.reason).toBe('no_database');
    // syncCalls + embedCalls are empty because DB-required phases skipped.
    expect(syncCalls.length).toBe(0);
    expect(embedCalls.length).toBe(0);
  });

  test('file lock blocks concurrent engine=null cycles', async () => {
    // Seed a lock file pointing at PID 1 (init/launchd — always alive on
    // unix, and never equals our test PID). Fresh mtime means "live holder".
    // With engine=null + the default phases selection, lint + backlinks
    // trigger NEEDS_LOCK_PHASES → acquireFileLock sees the live holder and
    // returns null → runCycle returns skipped/cycle_already_running.
    const { writeFileSync, mkdirSync } = require('fs');
    const path = require('path');
    mkdirSync(path.dirname(lockFile), { recursive: true });
    writeFileSync(lockFile, `1\n${new Date().toISOString()}\n`);

    const report = await runCycle(null, { brainDir: '/tmp/brain' });
    expect(report.status).toBe('skipped');
    expect(report.reason).toBe('cycle_already_running');
    // None of the filesystem phases ran because the lock blocked entry.
    expect(lintCalls.length).toBe(0);
    expect(backlinksCalls.length).toBe(0);
  });

  test('a live holder whose lock file is older than 5 minutes is treated as stale', async () => {
    const { writeFileSync, mkdirSync, utimesSync } = require('fs');
    const path = require('path');
    mkdirSync(path.dirname(lockFile), { recursive: true });
    writeFileSync(lockFile, `1\n${new Date().toISOString()}\n`);
    const sixMinutesAgo = new Date(Date.now() - 6 * 60 * 1000);
    utimesSync(lockFile, sixMinutesAgo, sixMinutesAgo);

    const report = await runCycle(null, { brainDir: '/tmp/brain' });
    expect(report.reason).not.toBe('cycle_already_running');
    expect(lintCalls.length).toBe(1);
  });
});

// ─── Status derivation ─────────────────────────────────────────────

describe('runCycle — status derivation', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
  });

  test('ok when work was done (non-dry-run)', async () => {
    const report = await runCycle(sharedEngine,{ brainDir: '/tmp/brain' });
    expect(['ok', 'partial']).toContain(report.status);
    // Non-dry-run fixtures produce work (fixes:2, added:4 etc.), so:
    expect(report.status).toBe('ok');
    expect(report.totals.lint_fixes).toBe(2);
    expect(report.totals.backlinks_added).toBe(3);
    expect(report.totals.pages_synced).toBe(6); // added + modified from sync mock
    expect(report.totals.pages_embedded).toBe(8);
    expect(report.totals.orphans_found).toBe(1);
  });

  test('schema_version is stable at "1"', async () => {
    const report = await runCycle(sharedEngine,{ brainDir: '/tmp/brain' });
    expect(report.schema_version).toBe('1');
  });

  test('CycleReport shape includes all required top-level fields', async () => {
    const report = await runCycle(sharedEngine,{ brainDir: '/tmp/brain' });
    expect(report).toHaveProperty('schema_version');
    expect(report).toHaveProperty('timestamp');
    expect(report).toHaveProperty('duration_ms');
    expect(report).toHaveProperty('status');
    expect(report).toHaveProperty('brain_dir');
    expect(report).toHaveProperty('phases');
    expect(report).toHaveProperty('totals');
  });
});

// ─── yieldBetweenPhases hook ─────────────────────────────────────

describe('runCycle — yieldBetweenPhases hook', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
  });

  test('hook is called between every phase', async () => {
    let hookCalls = 0;
    await runCycle(sharedEngine,{
      brainDir: '/tmp/brain',
      yieldBetweenPhases: async () => {
        hookCalls++;
      },
    });
    // v0.26.5: 9 phases (added `purge`).
    // v0.29:   10 phases (added `recompute_emotional_weight`).
    // v0.31:   11 phases (added `consolidate` between recompute and embed).
    // v0.32.2: 12 phases (added `extract_facts` between extract and patterns).
    // v0.33.3: 13 phases (added `resolve_symbol_edges` between extract_facts and patterns) → 13 yield calls.
    // v0.36.1.0: 16 phases (added `propose_takes`, `grade_takes`, `calibration_profile` between consolidate and embed).
    // v0.39.0.0: 17 phases (added `schema-suggest` between orphans and purge — T12 schema cathedral).
    // v0.41.2.0: 19 phases (added `extract_atoms` after extract_facts + `synthesize_concepts` after patterns).
    // v0.41.11.0: 20 phases (added `conversation_facts_backfill` between consolidate and propose_takes).
    // v0.41.39 (#1700) + v0.42.0.0: 22 phases (added `enrich_thin` AND `skillopt`
    // between conversation_facts_backfill and embed — both landed in this merge).
    // #2653: 23 phases (added `drift` between calibration_profile and
    // conversation_facts_backfill). #5876: 24 (added `chronicle` after drift).
    // GBRA-40 Lane D: 25 (added `facts_drain` after chronicle).
    // Temporal typed edges: 26 (added `edge_contradictions` after calibration_profile).
    // C4 pinned questions: 27 (added `standing_questions` after drift).
    // #6188: 28 (added `fence_repair` after sync). #6377: 29 (added `content_repair` after fence_repair).
    // #6865: 30 (added `unindexed_files` after content_repair).
    // GBRA-216: 31 (added `claim_conflicts` after edge_contradictions).
    // GBRA-438: 32 (added `bookkeeping_gc` after purge).
    // Nightly learning PR 1: 33 (added `learning_derive` after schema-suggest, before purge). #9906: 34 (+synthesize_people).
    // #13874: 33 (`enrich_thin` removed). #13897: 32 (`consolidate` removed).
    expect(hookCalls).toBe(32);
  });

  test('hook exceptions do not abort the cycle', async () => {
    const report = await runCycle(sharedEngine,{
      brainDir: '/tmp/brain',
      yieldBetweenPhases: async () => {
        throw new Error('synthetic hook error');
      },
    });
    // v0.33.3: 13 phases (v0.32.2's 12 + resolve_symbol_edges).
    // v0.36.1.0: 16 phases (Hindsight calibration wave adds propose_takes, grade_takes, calibration_profile).
    // v0.39.0.0: 17 phases (T12 schema-suggest phase between orphans and purge).
    // v0.41.11.0: 20 phases (+extract_atoms, +synthesize_concepts, +conversation_facts_backfill).
    // v0.41.39 (#1700) + v0.42.0.0: 22 phases (+enrich_thin, +skillopt).
    // #2653: 23 phases (+drift). #5876: 24 (+chronicle). GBRA-40 Lane D: 25 (+facts_drain). Temporal typed edges: 26 (+edge_contradictions). C4: 27 (+standing_questions).
    // #6188: 28 (+fence_repair). #6377: 29 (+content_repair). #6865: 30 (+unindexed_files).
    // GBRA-216: 31 (+claim_conflicts). GBRA-438: 32 (+bookkeeping_gc). Nightly learning PR 1: 33 (+learning_derive). #9906: 34 (+synthesize_people). #13874: 33 (-enrich_thin). #13897: 32 (-consolidate).
    expect(report.phases.length).toBe(32);
  });
});

// ─────────────────────────────────────────────────────────────────
// Wave regression guards (#417 + Codex F2)
// ─────────────────────────────────────────────────────────────────

describe('runCycle — incremental extract slug propagation (#417)', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
    syncCalls = [];
    extractCalls = [];
  });

  test('cycle threads sync.pagesAffected into extract phase as the slugs argument', async () => {
    // performSync mock returns pagesAffected = ['a', 'b']. The extract phase
    // must receive those exact slugs, not undefined (which would trigger a full walk).
    await runCycle(sharedEngine, { brainDir: '/tmp/brain' });

    // Sync ran once
    expect(syncCalls.length).toBe(1);
    // Extract ran once with the slugs from sync (not undefined)
    expect(extractCalls.length).toBe(1);
    expect(extractCalls[0].slugs).toEqual(['a', 'b']);
  });

  test('extract phase falls back to full walk when sync was skipped (slugs undefined)', async () => {
    // Run only the extract phase — sync didn't run, so syncPagesAffected
    // is undefined and extract should walk the full directory (slugs:undefined).
    await runCycle(sharedEngine, { brainDir: '/tmp/brain', phases: ['extract'] });

    expect(syncCalls.length).toBe(0);
    expect(extractCalls.length).toBe(1);
    expect(extractCalls[0].slugs).toBeUndefined();
  });
});

describe('runCycle — Codex F2: noExtract is gated on whether extract phase runs', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
    syncCalls = [];
    extractCalls = [];
  });

  test('full cycle (sync + extract): noExtract=true so sync skips inline extraction (extract phase handles it)', async () => {
    await runCycle(sharedEngine, { brainDir: '/tmp/brain', phases: ['sync', 'extract'] });

    expect(syncCalls.length).toBe(1);
    expect(syncCalls[0].noExtract).toBe(true);  // dedupe enabled
    expect(extractCalls.length).toBe(1);        // extract phase ran
  });

  test('phases:[sync] only: noExtract=false so sync runs inline extraction (no silent extract drop)', async () => {
    await runCycle(sharedEngine, { brainDir: '/tmp/brain', phases: ['sync'] });

    expect(syncCalls.length).toBe(1);
    // Critical: noExtract must be false here. If it were true, the user just lost
    // their extraction without any indication. This is the F2 regression guard.
    expect(syncCalls[0].noExtract).toBe(false);
    expect(extractCalls.length).toBe(0); // extract phase did NOT run
  });
});

// ─── sourceId resolution (regression #475) ─────────────────────────
//
// Production OpenClaw deployment hit a 30+ min hang on every autopilot
// cycle because runPhaseSync was calling performSync without sourceId,
// so sync read the global config.sync.last_commit key (which had drifted
// out of git history after a force-push GC'd the commit). The per-source
// sources.last_commit anchor was valid the entire time. PR #475 added
// resolveSourceForDir() so the cycle reads the per-source anchor instead.
//
// These tests pin the resolver -> performSync(opts.sourceId) plumbing.

describe('runCycle — sourceId resolution (regression #475)', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
    await (sharedEngine as any).db.query('DELETE FROM sources');
  });

  test('seeded sources row → performSync receives matching sourceId', async () => {
    await (sharedEngine as any).db.query(
      `INSERT INTO sources (id, name, local_path) VALUES ($1, $2, $3)`,
      ['default', 'default', '/tmp/brain-475-a'],
    );
    await runCycle(sharedEngine, { brainDir: '/tmp/brain-475-a' });
    expect(syncCalls.at(-1)?.sourceId).toBe('default');
  });

  test('seeded sources row → orphans phase receives matching sourceId', async () => {
    await (sharedEngine as any).db.query(
      `INSERT INTO sources (id, name, local_path) VALUES ($1, $2, $3)`,
      ['alpha', 'alpha', '/tmp/brain-2349-alpha'],
    );
    await runCycle(sharedEngine, { brainDir: '/tmp/brain-2349-alpha', phases: ['orphans'] });
    expect(orphansOpts.at(-1)).toEqual({ sourceId: 'alpha' });
  });

  // schema-suggest (T12 cathedral phase) was never threaded through
  // cycleSourceId — it silently fell back to 'default' for every source,
  // the same bug class as #1586 (synthesize) and #2666 (patterns), just
  // undiscovered for this phase. Pins the fix: the resolved per-source id
  // must reach runSchemaSuggestPhase the same way it reaches orphans/sync.
  test('seeded sources row → schema-suggest phase receives matching sourceId (not "default")', async () => {
    await (sharedEngine as any).db.query(
      `INSERT INTO sources (id, name, local_path) VALUES ($1, $2, $3)`,
      ['bravo', 'bravo', '/tmp/brain-schema-suggest-bravo'],
    );
    await runCycle(sharedEngine, { brainDir: '/tmp/brain-schema-suggest-bravo', phases: ['schema-suggest'] });
    expect(schemaSuggestOpts.at(-1)?.sourceId).toBe('bravo');
  });

  test('forceGlobalOrphans keeps orphans brain-wide even when brainDir maps to a source', async () => {
    await (sharedEngine as any).db.query(
      `INSERT INTO sources (id, name, local_path) VALUES ($1, $2, $3)`,
      ['global-source', 'global-source', '/tmp/brain-2349-global'],
    );
    await runCycle(sharedEngine, {
      brainDir: '/tmp/brain-2349-global',
      phases: ['embed', 'orphans', 'purge'],
      forceGlobalOrphans: true,
    });
    expect(orphansOpts.at(-1)).toEqual({});
  });

  test('no matching sources row → performSync receives sourceId=undefined', async () => {
    await runCycle(sharedEngine, { brainDir: '/tmp/brain-475-b' });
    expect(syncCalls.at(-1)?.sourceId).toBeUndefined();
  });

  test('different brainDir than registered source → undefined (no cross-match)', async () => {
    await (sharedEngine as any).db.query(
      `INSERT INTO sources (id, name, local_path) VALUES ($1, $2, $3)`,
      ['other', 'other', '/some/other/brain'],
    );
    await runCycle(sharedEngine, { brainDir: '/tmp/brain-475-c' });
    expect(syncCalls.at(-1)?.sourceId).toBeUndefined();
  });

  test('sources table missing (very old brain) → catch returns undefined, sync still runs', async () => {
    // CRITICAL: do NOT DROP TABLE on the shared engine. initSchema() only
    // re-runs PENDING migrations; once schema_version is at latest, the
    // v20 migration that creates `sources` will not re-execute. Use a
    // fresh one-shot engine so the shared engine isn't degraded for
    // every later test in this file.
    const fresh = new PGLiteEngine();
    await fresh.connect({});
    await fresh.initSchema();
    await (fresh as any).db.query('DROP TABLE IF EXISTS sources CASCADE');
    try {
      await runCycle(fresh, { brainDir: '/tmp/brain-475-d' });
      expect(syncCalls.at(-1)?.sourceId).toBeUndefined();
    } finally {
      await fresh.disconnect();
    }
  });

  test('multiple rows with same local_path → resolver returns one matching id (non-deterministic)', async () => {
    // Schema has no UNIQUE on local_path; SQL has no ORDER BY. Either id
    // is acceptable; the contract is "any matching id, never null when
    // matches exist." This test pins behavior so the follow-up
    // UNIQUE-constraint TODO has a regression target.
    await (sharedEngine as any).db.query(
      `INSERT INTO sources (id, name, local_path) VALUES
        ('first', 'first', '/tmp/brain-475-e'),
        ('second', 'second', '/tmp/brain-475-e')`,
    );
    await runCycle(sharedEngine, { brainDir: '/tmp/brain-475-e' });
    const sourceId = syncCalls.at(-1)?.sourceId;
    expect(sourceId).toBeDefined();
    expect(['first', 'second']).toContain(sourceId as string);
  });

  test('empty-string id row → resolver propagates as "" (defensive)', async () => {
    // Schema has id as PRIMARY KEY (NOT NULL), so NULL id can't happen.
    // Empty string CAN be inserted, and the resolver's `rows[0]?.id`
    // would treat any falsy id as "no source" via the optional chain.
    // This test pins the current behavior (we DO pass '' through to
    // performSync) so a future refactor doesn't silently regress it.
    await (sharedEngine as any).db.query(
      `INSERT INTO sources (id, name, local_path) VALUES ('', 'empty', '/tmp/brain-475-f')`,
    );
    await runCycle(sharedEngine, { brainDir: '/tmp/brain-475-f' });
    expect(syncCalls.at(-1)?.sourceId).toBe('');
  });
});

// ─── issue #2860: --once one-shot phase-enabled bypass (onceForPhase) ─
//
// CycleOpts.onceForPhase is deliberately typed as a single CyclePhase (not
// a boolean) so the override can never leak to a phase other than the one
// it names — even if a caller passes a wider `phases` array than the CLI
// does (dream.ts always restricts to `phases: [phase]` when --once is
// set). This exercises that boundary directly against runCycle, using the
// real (unmocked) patterns.ts module — cheap because with zero reflections
// seeded it never reaches an LLM call regardless of the enabled gate.
describe('runCycle — onceForPhase bypasses only the named phase (issue #2860)', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
    await sharedEngine.setConfig('dream.patterns.enabled', 'false');
  });

  afterEach(async () => {
    // Restore default so later describe blocks in this file (which run
    // patterns as part of the full ALL_PHASES cycle) aren't affected.
    await sharedEngine.setConfig('dream.patterns.enabled', 'true');
  });

  test('onceForPhase matching the requested phase bypasses its disabled gate', async () => {
    const report = await runCycle(sharedEngine, {
      brainDir: '/tmp/brain-2860-a',
      phases: ['patterns'],
      onceForPhase: 'patterns',
    });
    const patternsResult = report.phases.find(p => p.phase === 'patterns');
    // Bypassed 'disabled' → falls through to the next gate (no reflections
    // seeded). If the override didn't work, this would read 'disabled'.
    expect(patternsResult?.status).toBe('skipped');
    expect((patternsResult?.details as { reason?: string })?.reason).toBe('insufficient_evidence');
  });

  test('onceForPhase naming a DIFFERENT phase does not leak the bypass', async () => {
    const report = await runCycle(sharedEngine, {
      brainDir: '/tmp/brain-2860-b',
      phases: ['patterns'],
      onceForPhase: 'synthesize', // mismatched — must NOT bypass patterns' gate
    });
    const patternsResult = report.phases.find(p => p.phase === 'patterns');
    expect(patternsResult?.status).toBe('skipped');
    expect((patternsResult?.details as { reason?: string })?.reason).toBe('disabled');
  });

  test('no onceForPhase set → unchanged behavior (still gated)', async () => {
    const report = await runCycle(sharedEngine, {
      brainDir: '/tmp/brain-2860-c',
      phases: ['patterns'],
    });
    const patternsResult = report.phases.find(p => p.phase === 'patterns');
    expect(patternsResult?.status).toBe('skipped');
    expect((patternsResult?.details as { reason?: string })?.reason).toBe('disabled');
  });

  test('config is never written by the override', async () => {
    await runCycle(sharedEngine, {
      brainDir: '/tmp/brain-2860-d',
      phases: ['patterns'],
      onceForPhase: 'patterns',
    });
    expect(await sharedEngine.getConfig('dream.patterns.enabled')).toBe('false');
  });
});

// ─── #4599: embed phase honours the stall watchdog's X6 contract ────
// runEmbedCore never throws on a stall; it returns reason:'stall_timeout'
// (embed-stall.ts). Every non-CLI consumer must convert that to a failure,
// otherwise a nightly drain the watchdog aborted is reported as a healthy
// embed phase and the dream/autopilot verdict never notices.

describe('runCycle — embed phase fails on stall_timeout (#4599)', () => {
  beforeEach(async () => {
    await truncateCycleLocks(sharedEngine);
  });

  test("reason:'stall_timeout' from runEmbedCore yields a failed embed phase", async () => {
    embedResultOverride = { reason: 'stall_timeout', failures: 1 };
    const report = await runCycle(sharedEngine, { brainDir: '/tmp/brain' });
    const embedPhase = report.phases.find(p => p.phase === 'embed');
    expect(embedPhase?.status).toBe('fail');
    expect(String(embedPhase?.error?.message)).toMatch(/stall_timeout/);
  });

  test('a normal result is still an ok embed phase', async () => {
    const report = await runCycle(sharedEngine, { brainDir: '/tmp/brain' });
    expect(report.phases.find(p => p.phase === 'embed')?.status).toBe('ok');
  });
});
