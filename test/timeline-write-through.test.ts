/**
 * #1856 — add_timeline_entry write-through on FS/git-canonical brains.
 *
 * Pre-fix, the op wrote ONLY the timeline_entries table: on a brain where
 * markdown on disk is the committable source of truth (`sync.repo_path` set),
 * every manual entry stranded — invisible to git and `gbrain get`, and
 * silently lost on any FS→DB rebuild. These tests pin the fix: the entry
 * reaches the canonical markdown through the same write-through seam pages
 * and facts use (resolvePageWriteTarget → writePageThrough), the stored DB
 * tuple matches what sync's FS extractor re-derives from the rendered bullet
 * (no duplicate on reconcile), and DB-only brains keep the exact pre-fix
 * behavior.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { operations } from '../src/core/operations.ts';
import type { Operation, OperationContext } from '../src/core/operations.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { writePageThrough, _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import {
  renderTimelineEntry,
  spliceTimelineBlock,
  writeTimelineEntryThrough,
} from '../src/core/timeline-write-through.ts';
import { writeFactsToFence } from '../src/core/facts/fence-write.ts';
import type { FenceInputFact } from '../src/core/facts/fence-write.ts';
import { extractTimelineFromContent } from '../src/commands/extract.ts';
import { registerMutationPreparer } from '../src/core/persistence/service.ts';
import { prepareSemanticPageMutation } from '../src/core/persistence/semantic-pages.ts';

const addTimelineEntryOp = operations.find((o) => o.name === 'add_timeline_entry') as Operation;
if (!addTimelineEntryOp) throw new Error('add_timeline_entry op missing');

let engine: PGLiteEngine;
let tmpRoot: string;
let brainDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  resetGateway();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  resetGateway();
  _resetWriteThroughCacheForTest();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-timeline-wt-'));
  brainDir = path.join(tmpRoot, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeCtx(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    engine,
    config: { engine: 'pglite' } as never,
    logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
    dryRun: false,
    remote: false,
    sourceId: 'default',
    ...overrides,
  };
}

async function seedPage(slug: string, body?: string): Promise<string> {
  const content = body ?? `---\ntitle: T\ntype: note\n---\n\n# Body ${slug}\n`;
  await importFromContent(engine, slug, content, {
    noEmbed: true,
    sourceId: 'default',
    sourcePath: `${slug}.md`,
  });
  const wt = await writePageThrough(engine, slug, { sourceId: 'default' });
  return wt.path ?? path.join(brainDir, `${slug}.md`);
}

async function timelineRowCount(slug: string): Promise<number> {
  const rows = await engine.executeRaw<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM timeline_entries te
      JOIN pages p ON p.id = te.page_id
     WHERE p.slug = $1 AND p.source_id = 'default'`,
    [slug],
  );
  return Number(rows[0]?.n ?? 0);
}

describe('add_timeline_entry on an FS-canonical brain (#1856)', () => {
  test('entry reaches the canonical markdown AND the DB', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'notes/acme-example';
    const filePath = await seedPage(slug);

    const res = await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-15',
      summary: 'Manual milestone added via timeline-add',
      source: 'meetings/2026-07-15',
    }) as { status: string; write_through?: { written?: boolean; path?: string } };

    expect(res.status).toBe('ok');
    expect(res.write_through?.written).toBe(true);
    expect(res.write_through?.path).toBeUndefined(); // receipts never expose private paths

    // THE #1856 assertion: the canonical markdown on disk carries the entry.
    const disk = fs.readFileSync(filePath, 'utf8');
    expect(disk).toContain('- **2026-07-15** | meetings/2026-07-15 — Manual milestone added via timeline-add');

    // DB row exists too, with the tuple the FS extractor recovers.
    const timeline = await engine.getTimeline(slug, { sourceId: 'default' });
    expect(timeline.length).toBe(1);
    expect(timeline[0].summary).toBe('Manual milestone added via timeline-add');
    expect(timeline[0].source).toBe('meetings/2026-07-15');

    // The page row's timeline text gained the bullet (`gbrain get` shows it).
    const page = await engine.getPage(slug, { sourceId: 'default' });
    expect(page?.timeline ?? '').toContain('Manual milestone added via timeline-add');
  });

  test('helper splices into a canonical file whose basename is near NAME_MAX (D-NEW-3, #5861)', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = `notes/${'a'.repeat(240)}`;
    const filePath = await seedPage(slug);
    expect(Buffer.byteLength(path.basename(filePath))).toBe(243);

    const out = await writeTimelineEntryThrough(engine, slug, 'default', {
      date: '2026-07-15',
      summary: 'Milestone on a long page name',
      source: 'meetings/2026-07-15',
    });

    expect(out.error).toBeUndefined();
    expect(out.handled).toBe(true);
    expect(fs.readFileSync(filePath, 'utf8')).toContain('Milestone on a long page name');
    expect(fs.readdirSync(path.dirname(filePath)).filter((name) => name.includes('.tmp.'))).toEqual([]);
  });

  test('FS→DB rebuild recovers the entry from the file (the P0 loss mode)', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'notes/rebuild-example';
    const filePath = await seedPage(slug);

    await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-15',
      summary: 'Survives the rebuild',
      source: 'meetings/2026-07-15',
    });
    const before = await engine.getTimeline(slug, { sourceId: 'default' });
    expect(before.length).toBe(1);

    // Simulate a wiped-DB rebuild: drop derived rows, re-import the canonical
    // file, re-run the FS extractor over its content.
    await engine.executeRaw(
      `DELETE FROM timeline_entries WHERE page_id IN
         (SELECT id FROM pages WHERE slug = $1 AND source_id = 'default')`,
      [slug],
    );
    const disk = fs.readFileSync(filePath, 'utf8');
    await importFromContent(engine, slug, disk, {
      noEmbed: true,
      sourceId: 'default',
      sourcePath: `${slug}.md`,
    });
    const extracted = extractTimelineFromContent(disk, slug);
    expect(extracted.length).toBe(1);
    await engine.addTimelineEntriesBatch(
      extracted.map((e) => ({ ...e, source_id: 'default' })),
    );

    const after = await engine.getTimeline(slug, { sourceId: 'default' });
    expect(after.length).toBe(1);
    expect(after[0].summary).toBe('Survives the rebuild');
    expect(after[0].source).toBe('meetings/2026-07-15');
  });

  test('sync re-extraction of the written file dedups (tuple convergence)', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'notes/dedup-example';
    const filePath = await seedPage(slug);

    // Summary contains a whitespace-flanked em-dash AND a hyphenated word —
    // exactly the shapes #1856 Bug 1 fragmented. The source-first bullet
    // render keeps them intact.
    await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-03-09',
      summary: 'Earliest instance — predating the media-release anchor.',
      source: 'email',
    });
    expect(await timelineRowCount(slug)).toBe(1);

    // What incremental sync does with the changed file: re-extract + batch
    // insert. Must conflict-no-op against the row the op already stored.
    const disk = fs.readFileSync(filePath, 'utf8');
    const extracted = extractTimelineFromContent(disk, slug);
    expect(extracted.length).toBe(1);
    expect(extracted[0].summary).toBe('Earliest instance — predating the media-release anchor.');
    expect(extracted[0].source).toBe('email');
    await engine.addTimelineEntriesBatch(
      extracted.map((e) => ({ ...e, source_id: 'default' })),
    );
    expect(await timelineRowCount(slug)).toBe(1);
  });

  test('no source given → provenance defaults to a round-trippable label', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'notes/no-source-example';
    const filePath = await seedPage(slug);

    await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-15',
      summary: 'No provenance given',
    });

    const timeline = await engine.getTimeline(slug, { sourceId: 'default' });
    expect(timeline.length).toBe(1);
    expect(timeline[0].summary).toBe('No provenance given');
    // Never '' on the FS path: a source-less bullet cannot round-trip
    // (the extractor assigns 'markdown' / splits summary-first bullets).
    expect(timeline[0].source).toBe('manual');

    const disk = fs.readFileSync(filePath, 'utf8');
    const extracted = extractTimelineFromContent(disk, slug);
    expect(extracted.length).toBe(1);
    expect(extracted[0].summary).toBe('No provenance given');
    expect(extracted[0].source).toBe('manual');
    await engine.addTimelineEntriesBatch(extracted.map((e) => ({ ...e, source_id: 'default' })));
    expect(await timelineRowCount(slug)).toBe(1);
  });

  test('detail rides along as indented lines and stays in the DB row', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'notes/detail-example';
    const filePath = await seedPage(slug);

    await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-15',
      summary: 'Milestone with detail',
      source: 'meetings/2026-07-15',
      detail: 'Longer free-text detail behind the summary.',
    });

    const disk = fs.readFileSync(filePath, 'utf8');
    expect(disk).toContain('  Longer free-text detail behind the summary.');
    const timeline = await engine.getTimeline(slug, { sourceId: 'default' });
    expect(timeline.length).toBe(1);
    expect(timeline[0].detail).toBe('Longer free-text detail behind the summary.');
    // The block still re-extracts to exactly one entry.
    expect(extractTimelineFromContent(disk, slug).length).toBe(1);
  });

  test('new entry splices date-ordered into an existing timeline section', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'notes/ordered-example';
    const body = [
      '---', 'title: T', 'type: note', '---', '',
      '# Body', '',
      '<!-- timeline -->', '',
      '## Timeline', '',
      '- **2026-07-01** | kickoff — Project kicked off.',
      '- **2026-07-20** | email — Draft went to review.', '',
    ].join('\n');
    const filePath = await seedPage(slug, body);

    await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-15',
      summary: 'Mid-window milestone',
      source: 'manual',
    });

    const disk = fs.readFileSync(filePath, 'utf8');
    const kickoff = disk.indexOf('2026-07-01');
    const mid = disk.indexOf('- **2026-07-15** | manual — Mid-window milestone');
    const review = disk.indexOf('2026-07-20** | email');
    expect(mid).toBeGreaterThan(kickoff);
    expect(review).toBeGreaterThan(mid);

    // Pre-existing bullets are untouched; the file re-extracts to 3 entries.
    expect(extractTimelineFromContent(disk, slug).length).toBe(3);
  });

  test('subagent sandbox stays DB-only even when a repo target resolves', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'wiki/agents/7/notes';
    const filePath = await seedPage(slug);
    const beforeDisk = fs.readFileSync(filePath, 'utf8');

    const res = await addTimelineEntryOp.handler(
      makeCtx({ viaSubagent: true, subagentId: 7 }),
      { slug, date: '2026-07-15', summary: 'Sandboxed entry' },
    ) as { write_through?: { written?: boolean; skipped?: string } };

    expect(res.write_through?.written).toBe(false);
    expect(res.write_through?.skipped).toBe('subagent_sandbox');
    expect(fs.readFileSync(filePath, 'utf8')).toBe(beforeDisk);
    const timeline = await engine.getTimeline(slug, { sourceId: 'default' });
    expect(timeline.length).toBe(1);
    expect(timeline[0].source).toBe('manual'); // same canonical tuple in database-only configurations
  });
});

/** Minimal fence input for the file-only-edit coexistence cases. */
function fenceFact(fact: string): FenceInputFact {
  return {
    fact,
    kind: 'fact',
    notability: 'high',
    source: 'mcp:put_page',
    visibility: 'world',
    confidence: 1.0,
    validFrom: new Date(Date.UTC(2026, 0, 1)),
    embedding: null,
    sessionId: null,
  };
}

describe('wave-C review: splice-under-lock, never whole-file regeneration', () => {
  test('BLOCKER: file-only fence lines survive a timeline add', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'people/fence-survivor';
    const filePath = await seedPage(slug);

    // File-only edit: the facts fence writer appends a `## Facts` fence to
    // the ON-DISK file directly (never engine.putPage), so the fence exists
    // on disk but not in the pages row. Regenerating the whole file from the
    // DB row silently reverts it — and the next extract_facts reconcile then
    // deletes the fence-owned fact rows.
    const fence = await writeFactsToFence(
      engine,
      { sourceId: 'default', localPath: brainDir, slug, resolutionSource: 'exact_page' },
      [fenceFact('Founded Widget-Co in 2017')],
    );
    expect(fence.inserted).toBe(1);
    expect(fs.readFileSync(filePath, 'utf8')).toContain('gbrain:facts:begin');

    const res = await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-15',
      summary: 'Post-fence milestone',
      source: 'manual',
    }) as { status: string; write_through?: { written?: boolean } };
    expect(res.status).toBe('ok');
    expect(res.write_through?.written).toBe(true);

    const disk = fs.readFileSync(filePath, 'utf8');
    // THE blocker assertion: the fence (a file-only edit) is still there…
    expect(disk).toContain('gbrain:facts:begin');
    expect(disk).toContain('Founded Widget-Co in 2017');
    // …AND the bullet landed.
    expect(disk).toContain('- **2026-07-15** | manual — Post-fence milestone');
  });

  test('bullet splices among existing bullets, not past a trailing facts fence', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'people/fence-placement';
    // #4756: writeFactsToFence no longer produces this shape (a first fence
    // now lands ABOVE the sentinel), but legacy pages written by older
    // versions still carry a trailing below-sentinel fence — the splice must
    // keep honoring the bullet boundary on them. Seed the legacy shape by
    // hand.
    const body = [
      '---', 'title: T', 'type: note', '---', '',
      '# Body', '',
      '<!-- timeline -->', '',
      '## Timeline', '',
      '- **2026-07-01** | kickoff — Project kicked off.', '',
      '## Facts', '',
      '<!--- gbrain:facts:begin -->', '',
      '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
      '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
      '| 1 | Fence row that must stay last | fact | 1.0 | world | medium | 2026-01-01 |  | test |  |',
      '<!--- gbrain:facts:end -->', '',
    ].join('\n');
    const filePath = await seedPage(slug, body);

    await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-20',
      summary: 'Latest milestone',
      source: 'manual',
    });
    await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-06-15',
      summary: 'Earlier milestone',
      source: 'manual',
    });

    const disk = fs.readFileSync(filePath, 'utf8');
    const newer = disk.indexOf('- **2026-07-20** | manual — Latest milestone');
    const first = disk.indexOf('- **2026-07-01**');
    const older = disk.indexOf('- **2026-06-15** | manual — Earlier milestone');
    const fenceBegin = disk.indexOf('gbrain:facts:begin');
    // #11787: a single-bullet timeline defaults newest-first, while an older bullet
    // splices after the last bullet and still before the trailing `## Facts` fence.
    expect(newer).toBeGreaterThan(-1);
    expect(first).toBeGreaterThan(newer);
    expect(older).toBeGreaterThan(first);
    expect(fenceBegin).toBeGreaterThan(older);
    expect(extractTimelineFromContent(disk, slug).length).toBe(3);
  });

  test('concurrent fence + timeline writers both land (page-lock serialization pin)', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'people/concurrent-writers';
    const filePath = await seedPage(slug);

    const [fenceRes, opRes] = await Promise.all([
      writeFactsToFence(
        engine,
        { sourceId: 'default', localPath: brainDir, slug, resolutionSource: 'exact_page' },
        [fenceFact('Concurrent fence fact')],
      ),
      addTimelineEntryOp.handler(makeCtx(), {
        slug,
        date: '2026-07-15',
        summary: 'Concurrent milestone',
        source: 'manual',
      }) as Promise<{ status: string }>,
    ]);
    expect(fenceRes.inserted).toBe(1);
    expect(opRes.status).toBe('ok');

    // Whichever writer went second must have read the first writer's rename,
    // not clobbered it — both artifacts are in the final file.
    const disk = fs.readFileSync(filePath, 'utf8');
    expect(disk).toContain('Concurrent fence fact');
    expect(disk).toContain('- **2026-07-15** | manual — Concurrent milestone');
  });

  test('failure after publication recovers and replays one canonical timeline mutation', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'notes/error-canonical';
    const filePath = await seedPage(slug);

    let calls = 0;
    registerMutationPreparer('add_timeline_entry', async (e, row, config) => {
      const prepared = await prepareSemanticPageMutation(e, row, config);
      return { ...prepared, apply: async tx => {
        if (++calls === 1) throw Object.assign(new Error('transient serialization failure'), { code: '40001' });
        return prepared.apply(tx);
      } };
    });
    let res: { status: string; write_through?: { written?: boolean; error?: string } };
    try { res = await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-15',
      summary: '  Multi-line\nsummary   with   noise  ',
      // no source → the canonical bullet carries 'manual'
    }) as typeof res; }
    finally { registerMutationPreparer('add_timeline_entry', prepareSemanticPageMutation); }
    expect(res.status).toBe('ok');
    expect(calls).toBe(2);
    expect(res.write_through?.written).toBe(true);
    expect(res.write_through?.error).toBeUndefined();

    // The bullet already reached the disk file, so the fallback row MUST be
    // the canonical tuple (source 'manual', collapsed one-line summary) —
    // the raw input tuple would duplicate on the next sync re-extract.
    const timeline = await engine.getTimeline(slug, { sourceId: 'default' });
    expect(timeline.length).toBe(1);
    expect(timeline[0].source).toBe('manual');
    expect(timeline[0].summary).toBe('Multi-line summary with noise');

    // Sync re-extract of the on-disk bullet conflicts-no-ops against it.
    const disk = fs.readFileSync(filePath, 'utf8');
    const extracted = extractTimelineFromContent(disk, slug);
    expect(extracted.length).toBe(1);
    await engine.addTimelineEntriesBatch(
      extracted.map((e) => ({ ...e, source_id: 'default' })),
    );
    expect(await timelineRowCount(slug)).toBe(1);
  });

  test('missing canonical file refuses a managed edit until the local deletion is resolved', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'notes/helper-file-missing';
    const filePath = await seedPage(slug);
    fs.rmSync(filePath);

    const out = await writeTimelineEntryThrough(engine, slug, 'default', {
      date: '2026-07-15',
      summary: 'x',
    });
    expect(out.handled).toBe(false);
    expect(out.skipped).toBe('file_missing');
    expect(fs.existsSync(filePath)).toBe(false); // no fabrication from the DB row

    await expect(addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-16',
      summary: 'DB-only entry',
    })).rejects.toMatchObject({ code: 'source_changed' });
    expect(fs.existsSync(filePath)).toBe(false);
    const timeline = await engine.getTimeline(slug, { sourceId: 'default' });
    expect(timeline.length).toBe(0);
  });
});

describe('add_timeline_entry on a DB-only brain', () => {
  test('no sync.repo_path → canonical tuple without file writes', async () => {
    const slug = 'notes/db-only-example';
    await importFromContent(engine, slug, `---\ntitle: T\ntype: note\n---\n\n# Body\n`, {
      noEmbed: true,
      sourceId: 'default',
    });

    const res = await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-15',
      summary: 'DB-only entry',
    }) as { status: string; write_through?: { written?: boolean; skipped?: string } };

    expect(res.status).toBe('ok');
    expect(res.write_through?.written).toBe(false);
    expect(res.write_through?.skipped).toBe('no_repo_configured');
    const timeline = await engine.getTimeline(slug, { sourceId: 'default' });
    expect(timeline.length).toBe(1);
    expect(timeline[0].source).toBe('manual');
    expect(fs.readdirSync(brainDir)).toEqual([]); // nothing written to disk
  });

  test('sync.write_through=false → DB-only by operator choice', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    await engine.setConfig('sync.write_through', 'false');
    _resetWriteThroughCacheForTest();
    const slug = 'notes/wt-off-example';
    await importFromContent(engine, slug, `---\ntitle: T\ntype: note\n---\n\n# Body\n`, {
      noEmbed: true,
      sourceId: 'default',
    });

    const res = await addTimelineEntryOp.handler(makeCtx(), {
      slug,
      date: '2026-07-15',
      summary: 'Opted-out entry',
    }) as { write_through?: { written?: boolean; skipped?: string } };

    expect(res.write_through?.written).toBe(false);
    expect(res.write_through?.skipped).toBe('disabled_by_config');
    expect((await engine.getTimeline(slug, { sourceId: 'default' }))[0].source).toBe('manual');
    expect(fs.readdirSync(brainDir)).toEqual([]);
  });

  test('missing page still raises the canonical page-not-found error', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const p = addTimelineEntryOp.handler(makeCtx(), {
      slug: 'notes/does-not-exist',
      date: '2026-07-15',
      summary: 'Orphan entry',
    });
    await expect(p).rejects.toThrow(/not found/);
  });
});

describe('writeTimelineEntryThrough helper', () => {
  test('returns handled:false with skipped reason when no repo is configured', async () => {
    const slug = 'notes/helper-skip';
    await importFromContent(engine, slug, `---\ntitle: T\ntype: note\n---\n\n# Body\n`, {
      noEmbed: true,
      sourceId: 'default',
    });
    const out = await writeTimelineEntryThrough(engine, slug, 'default', {
      date: '2026-07-15',
      summary: 'x',
    });
    expect(out.handled).toBe(false);
    expect(out.skipped).toBe('no_repo_configured');
  });

  test('never throws — engine failure surfaces as handled:false + error', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'notes/helper-throw';
    await seedPage(slug);
    // The row insert runs on the maintenance transaction's engine, so the fault is injected there too.
    const failing = <T extends object>(base: T): T => new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'addTimelineEntry') {
          return async () => { throw new Error('boom'); };
        }
        if (prop === 'transaction') {
          return (fn: (tx: PGLiteEngine) => Promise<unknown>) => (target as PGLiteEngine).transaction(tx => fn(failing(tx as PGLiteEngine)));
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const broken = failing(engine);
    const out = await writeTimelineEntryThrough(broken, slug, 'default', {
      date: '2026-07-15',
      summary: 'x',
    });
    expect(out.handled).toBe(false);
    expect(out.error).toContain('boom');
  });
});

describe('renderTimelineEntry / spliceTimelineBlock units', () => {
  test('renders a source-first bullet whose extraction round-trips exactly', () => {
    const r = renderTimelineEntry(
      { date: '2026-03-09', summary: 'YouGov delivered results. [Source: email, 2026-03-09]', source: 'email' },
      'notes/x',
    );
    expect(r).not.toBeNull();
    expect(r!.canonical).toEqual({
      date: '2026-03-09',
      source: 'email',
      summary: 'YouGov delivered results. [Source: email, 2026-03-09]',
    });
  });

  test('collapses multi-line summaries onto the bullet line', () => {
    const r = renderTimelineEntry({ date: '2026-01-01', summary: 'line one\nline two', source: 's' }, 'notes/x');
    expect(r).not.toBeNull();
    expect(r!.block).toBe('- **2026-01-01** | s — line one line two');
  });

  test('whitespace-only summary is not renderable', () => {
    expect(renderTimelineEntry({ date: '2026-01-01', summary: '   ' }, 'notes/x')).toBeNull();
  });

  test('detail carrying its own citation stays canonical without double extraction', () => {
    const r = renderTimelineEntry(
      { date: '2026-01-01', summary: 'S', source: 's', detail: 'See [Source: email, 2026-02-02] thread' },
      'notes/x',
    );
    expect(r).not.toBeNull();
    expect(r!.block).toBe('- **2026-01-01** | s — S\n  See [Source: email, 2026-02-02] thread');
    expect(extractTimelineFromContent(r!.block, 'notes/x')).toHaveLength(1);
  });

  test('splice into empty timeline creates the heading', () => {
    expect(spliceTimelineBlock('', '2026-01-01', '- **2026-01-01** | s — S'))
      .toBe('## Timeline\n\n- **2026-01-01** | s — S');
  });

  test('splice preserves a descending list order', () => {
    const text = [
      '## Timeline', '',
      '- **2026-07-20** | email — Later.',
      '- **2026-07-01** | kickoff — Earlier.',
    ].join('\n');
    const out = spliceTimelineBlock(text, '2026-07-15', '- **2026-07-15** | manual — Mid.');
    const lines = out.split('\n').filter((l) => l.startsWith('- '));
    expect(lines).toEqual([
      '- **2026-07-20** | email — Later.',
      '- **2026-07-15** | manual — Mid.',
      '- **2026-07-01** | kickoff — Earlier.',
    ]);
  });
});

describe('a source holding the bullet delimiter is refused, never split into source and summary', () => {
  test('renderTimelineEntry returns null when " — " or " - " in the source would move text into the summary', () => {
    expect(renderTimelineEntry({ date: '2026-03-10', summary: 'Closed round', source: 'Email - Bob' }, 'notes/x')).toBeNull();
    expect(renderTimelineEntry({ date: '2026-03-09', summary: 'Signed term sheet', source: 'Call with Sam — Partner' }, 'notes/x')).toBeNull();
  });

  test('sources and summaries that read back as sent keep their exact canonical tuple', () => {
    const cases: Array<[{ source: string; summary: string }, { source: string; summary: string }]> = [
      [{ source: '[notes/a](notes/a)', summary: 'Mentioned' }, { source: '[notes/a](notes/a)', summary: 'Mentioned' }],
      [{ source: 'https://example.com/x-y', summary: 'Read it' }, { source: 'https://example.com/x-y', summary: 'Read it' }],
      [{ source: '', summary: 'No source' }, { source: 'manual', summary: 'No source' }],
      [{ source: 'meeting', summary: 'Talked about A - B tradeoff' }, { source: 'meeting', summary: 'Talked about A - B tradeoff' }],
      [{ source: 'meeting', summary: 'Linked [x](notes/x) and **bold**' }, { source: 'meeting', summary: 'Linked [x](notes/x) and **bold**' }],
      [{ source: 'a|b', summary: 'pipe' }, { source: 'a|b', summary: 'pipe' }],
    ];
    for (const [input, expected] of cases) {
      expect(renderTimelineEntry({ date: '2026-03-10', ...input }, 'notes/x')?.canonical).toEqual({ date: '2026-03-10', ...expected });
    }
  });

  test('add_timeline_entry on a managed page refuses the entry and writes nothing to the file or the database', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'notes/dashed-source';
    const filePath = await seedPage(slug);
    const before = fs.readFileSync(filePath, 'utf8');

    await expect(addTimelineEntryOp.handler(makeCtx(), {
      slug, date: '2026-03-10', summary: 'Closed round', source: 'Email - Bob',
    })).rejects.toThrow('The timeline entry cannot be represented losslessly in Markdown.');

    expect(fs.readFileSync(filePath, 'utf8')).toBe(before);
    expect(await engine.getTimeline(slug, { sourceId: 'default' })).toEqual([]);

    const ok = await addTimelineEntryOp.handler(makeCtx(), {
      slug, date: '2026-03-10', summary: 'Closed round', source: 'email',
    }) as { status: string };
    expect(ok.status).toBe('ok');
    const timeline = await engine.getTimeline(slug, { sourceId: 'default' });
    expect(timeline.map(t => [t.source, t.summary])).toEqual([['email', 'Closed round']]);
  });
});
