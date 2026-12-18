/**
 * Regression tests for #12319: a >1 MiB segmented page whose compiled_truth holds a bare dated
 * `## Timeline` or `## History` section with an empty timeline must emit #7738's trailing empty
 * `<!-- timeline -->` sentinel across every segmented Markdown renderer (`segmentedExportMarkdown`,
 * `unreadPageFile` via `add_tag`/`remove_tag`, `gbrain export` -> import, and `segmentedMarkdownDocument`
 * / `get_page(view: 'markdown')` / `streamSegmentedGet`).
 *
 * PGLite always; PostgreSQL 16 when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import {
  exportBodyLedger,
  inlineExportMarkdown,
  readExportPage,
  readExportWithdrawals,
  segmentedExportHead,
  segmentedExportMarkdown,
} from '../../src/core/export-snapshot.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { needsEmptyTimelineSentinel, parseMarkdown, serializePageToMarkdown } from '../../src/core/markdown.ts';
import { StreamedTruthSentinelTracker } from '../../src/core/streamed-timeline-sentinel.ts';
import { operations, type OperationContext } from '../../src/core/operations.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import { materializeSegmentedBody } from '../../src/core/page-body/ingest.ts';
import { openSegmentedBody } from '../../src/core/page-body/read-range.ts';
import { markdownHead, segmentedMarkdownDocument } from '../../src/core/page-window/segmented.ts';
import { formatGetPage, streamSegmentedGet } from '../../src/cli/page-render.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { openTwinBrain, type TwinBrain } from '../helpers/segmented-twins.ts';
import { fileOf } from '../helpers/segmented-withdrawal.ts';
import { testBackends } from '../helpers/test-backends.ts';

const getPage = operations.find(o => o.name === 'get_page')!;
const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };

const BIG_PROSE = Array.from(
  { length: 22_000 },
  (_, i) => `Paragraph ${i} of the meeting log with acme-example.`,
).join('\n\n');

const DATED_TIMELINE_SECTION = [
  '## Timeline',
  '',
  '- **2024-01-01** | board — Acme Example founded',
  '- **2024-06-01** | board — Series A closed',
].join('\n');

const DATED_HISTORY_SECTION = [
  '## History',
  '',
  '- 2023-03-15: Prototype completed for acme-example',
  '- 2024-02-20: General availability shipped',
].join('\n');

const PROSE_HISTORY_SECTION = [
  '## History',
  '',
  'Acme Example began as a synthetic research project with no dated bullets.',
].join('\n');

function docWithEmptySentinel(title: string, section: string): string {
  return `---\ntype: note\ntitle: ${title}\n---\n\n${BIG_PROSE}\n\n${section}\n\n<!-- timeline -->\n`;
}

function docWithoutTimeline(title: string, section: string): string {
  return `---\ntype: note\ntitle: ${title}\n---\n\n${BIG_PROSE}\n\n${section}\n`;
}

function docWithTimeline(title: string): string {
  return `---\ntype: note\ntitle: ${title}\n---\n\n${BIG_PROSE}\n\n${DATED_TIMELINE_SECTION}\n\n<!-- timeline -->\n\n- **2025-01-01** | board — Actual timeline entry\n`;
}

async function openPostgresOrLite(
  kind: 'pglite' | 'postgres',
  createLite: () => PGLiteEngine,
): Promise<{ engine: BrainEngine; close: () => Promise<void> }> {
  if (kind === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
  const engine = createLite();
  await engine.connect({});
  await engine.initSchema();
  return { engine, close: () => engine.disconnect() };
}

async function exportRendered(engine: BrainEngine, slug: string): Promise<string> {
  return engine.transaction(async tx => {
    const [key] = await tx.executeRaw<{ id: string; source_id: string; slug: string }>(
      'SELECT id::text AS id, source_id, slug FROM pages WHERE source_id=$1 AND slug=$2',
      ['default', slug],
    );
    const withdrawals = await readExportWithdrawals(tx, 'default');
    const snap = await readExportPage(tx, key!, withdrawals);
    if (snap.page.body_storage === 'segmented') {
      const head = segmentedExportHead(snap);
      const parts: Buffer[] = [];
      for await (const piece of segmentedExportMarkdown(tx, snap.page, exportBodyLedger(snap.page.slug, withdrawals), head)) {
        parts.push(Buffer.from(piece));
      }
      return Buffer.concat(parts).toString('utf8');
    }
    return inlineExportMarkdown(snap);
  });
}

function opCtx(engine: BrainEngine, remote: boolean): OperationContext {
  return {
    engine,
    config: {} as GBrainConfig,
    logger: noopLogger,
    dryRun: false,
    remote,
    sourceId: 'default',
    ...(remote
      ? {
          transport: 'http',
          auth: {
            token: 'fixture',
            clientId: 'sentinel-test',
            principal: { kind: 'oauth_client', id: 'sentinel-test' },
            scopes: ['read'],
            sourceId: 'default',
            allowedSources: ['default'],
          },
        }
      : {}),
  } as unknown as OperationContext;
}

for (const kind of testBackends()) {
  describe(`segmented empty <!-- timeline --> sentinel parity (${kind})`, () => {
    let inlineEngine: BrainEngine;
    let segmentedEngine: BrainEngine;
    let reimportEngine: BrainEngine;
    const closers: Array<() => Promise<void>> = [];

    const CASES = [
      { slug: 'notes/dated-timeline', content: docWithEmptySentinel('Dated Timeline Log', DATED_TIMELINE_SECTION), expectSentinel: true },
      { slug: 'notes/dated-history', content: docWithEmptySentinel('Dated History Log', DATED_HISTORY_SECTION), expectSentinel: true },
      { slug: 'notes/prose-history', content: docWithoutTimeline('Prose History Log', PROSE_HISTORY_SECTION), expectSentinel: false },
      { slug: 'notes/with-timeline', content: docWithTimeline('Real Timeline Log'), expectSentinel: false },
    ] as const;

    beforeAll(async () => {
      const inl = await openPostgresOrLite(kind, () => new PGLiteEngine());
      const seg = await openPostgresOrLite(kind, () => new PGLiteEngine());
      const rei = await openPostgresOrLite(kind, () => new PGLiteEngine());
      inlineEngine = inl.engine;
      segmentedEngine = seg.engine;
      reimportEngine = rei.engine;
      closers.push(inl.close, seg.close, rei.close);
      await reimportEngine.setConfig('pages.segmented_storage', 'on');
      await inlineEngine.setConfig('pages.segmented_storage', 'off');
      await segmentedEngine.setConfig('pages.segmented_storage', 'on');
      for (const c of CASES) {
        await importFromContent(inlineEngine, c.slug, c.content, { sourceId: 'default', noEmbed: true });
        await importFromContent(segmentedEngine, c.slug, c.content, { sourceId: 'default', noEmbed: true });
        const [rInl] = await inlineEngine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug=$1', [c.slug]);
        const [rSeg] = await segmentedEngine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug=$1', [c.slug]);
        expect(rInl?.body_storage).toBe('inline');
        expect(rSeg?.body_storage).toBe('segmented');
      }
    }, 300_000);

    afterAll(async () => {
      for (const close of closers) await close();
    });

    test('segmentedExportMarkdown matches inlineExportMarkdown byte-for-byte across dated, prose, and non-empty timeline cases', async () => {
      for (const c of CASES) {
        const expected = await exportRendered(inlineEngine, c.slug);
        const actual = await exportRendered(segmentedEngine, c.slug);
        expect(actual.endsWith('\n\n<!-- timeline -->\n')).toBe(c.expectSentinel);
        expect(actual === expected).toBe(true);
      }
    }, 120_000);

    test('export -> import round-trip keeps dated ## Timeline in compiled_truth with empty timeline and stable second export', async () => {
      const exportedA = await exportRendered(segmentedEngine, 'notes/dated-timeline');
      expect(exportedA.endsWith('\n\n<!-- timeline -->\n')).toBe(true);

      await importFromContent(reimportEngine, 'notes/dated-timeline', exportedA, { sourceId: 'default', noEmbed: true });
      const [row] = await reimportEngine.executeRaw<{ id: number; body_storage: string }>(
        'SELECT id, body_storage FROM pages WHERE source_id=$1 AND slug=$2',
        ['default', 'notes/dated-timeline'],
      );
      expect(row?.body_storage).toBe('segmented');
      const body = await materializeSegmentedBody(reimportEngine, Number(row!.id), 'default');
      expect(body.timeline).toBe('');
      expect(body.compiled_truth).toContain('## Timeline');
      expect(body.compiled_truth).toContain('Acme Example founded');

      const exportedB = await exportRendered(reimportEngine, 'notes/dated-timeline');
      expect(exportedB === exportedA).toBe(true);
    }, 180_000);

    test('segmentedMarkdownDocument, get_page view=markdown (local and remote), and streamSegmentedGet match inline bytes', async () => {
      for (const c of CASES) {
        const snapSeg = (await segmentedEngine.readPageSnapshot(c.slug, { sourceId: 'default' }))!;
        const snapInl = (await inlineEngine.readPageSnapshot(c.slug, { sourceId: 'default' }))!;
        const expectedTrusted = serializePageToMarkdown(snapInl.page, snapInl.tags);

        // Direct segmentedMarkdownDocument (trusted)
        const body = await openSegmentedBody(segmentedEngine, {
          pageId: Number(snapSeg.page.id),
          pin: { revision: snapSeg.revision, generation: snapSeg.bodyGeneration },
        });
        const doc = await segmentedMarkdownDocument(segmentedEngine, body, markdownHead(snapSeg.page, snapSeg.tags), 'trusted');
        const parts: Buffer[] = [];
        for await (const chunk of doc.stream()) parts.push(chunk);
        expect(Buffer.concat(parts).toString('utf8') === expectedTrusted).toBe(true);

        // streamSegmentedGet (local gbrain get)
        let refusal: unknown;
        try {
          await getPage.handler(opCtx(segmentedEngine, false), { slug: c.slug });
        } catch (err) {
          refusal = err;
        }
        expect(refusal).toBeInstanceOf(OperationError);
        const streamed: string[] = [];
        expect(await streamSegmentedGet(segmentedEngine, { slug: c.slug }, refusal, async t => { streamed.push(t); })).toBe(true);
        const inlinePrint = formatGetPage(await getPage.handler(opCtx(inlineEngine, false), { slug: c.slug }) as Record<string, any>);
        expect(streamed.join('') === inlinePrint).toBe(true);

        // get_page(body='window', view='markdown') parity for BOTH local (trusted) and remote, cold + warm cache
        for (const remote of [false, true]) {
          const inlRes = await getPage.handler(opCtx(inlineEngine, remote), { slug: c.slug, body: 'window', view: 'markdown', bytes: { offset: 0, length: 4096 } }) as Record<string, any>;
          const segCold = await getPage.handler(opCtx(segmentedEngine, remote), { slug: c.slug, body: 'window', view: 'markdown', bytes: { offset: 0, length: 4096 } }) as Record<string, any>;
          expect(segCold.size.total_bytes).toBe(inlRes.size.total_bytes);
          expect(segCold.size.total_lines).toBe(inlRes.size.total_lines);
          expect(segCold.size.sha256).toBe(inlRes.size.sha256);

          // Warm tail window hits cached page_view_digests and returns exact trailing bytes
          const tailOffset = Math.max(0, Number(inlRes.size.total_bytes) - 256);
          const inlTail = await getPage.handler(opCtx(inlineEngine, remote), { slug: c.slug, body: 'window', view: 'markdown', bytes: { offset: tailOffset, length: 512 } }) as Record<string, any>;
          const segWarm = await getPage.handler(opCtx(segmentedEngine, remote), { slug: c.slug, body: 'window', view: 'markdown', bytes: { offset: tailOffset, length: 512 } }) as Record<string, any>;
          expect(segWarm.size.total_bytes).toBe(inlTail.size.total_bytes);
          expect(segWarm.size.sha256).toBe(inlTail.size.sha256);
          expect(segWarm.window.text).toBe(inlTail.window.text);
          if (c.expectSentinel) {
            expect(segWarm.window.text).toContain('\n\n<!-- timeline -->\n');
            if (!remote) expect(segWarm.window.text.endsWith('\n\n<!-- timeline -->\n')).toBe(true);
          }
        }
      }
    }, 180_000);
  });

  describe(`managed brain tag/append lockout regression #12319 (${kind})`, () => {
    let brain: TwinBrain;
    const SLUG = 'notes/meeting-log';

    beforeAll(async () => {
      brain = await openTwinBrain(kind, [], async seed => {
        await seed.setSwitch(true);
      });
      mkdirSync(join(brain.root, 'notes'), { recursive: true });
    }, 300_000);

    afterAll(() => brain.close(), 120_000);

    test('appending a dated ## Timeline section to a >1 MiB segmented page survives multiple tags and follow-up appends without source_changed', async () => {
      const initial = `---\ntitle: Meeting log\ntype: note\n---\n\n${BIG_PROSE}\n`;
      expect(await brain.call('put_page', { slug: SLUG, content: initial })).toMatchObject({ state: 'committed' });
      expect(await brain.storageOf(SLUG)).toBe('segmented');

      const appended = await brain.call('append_page', { slug: SLUG, text: `\n${DATED_TIMELINE_SECTION}` });
      expect(appended.receipt?.state ?? appended.state).toBe('committed');
      expect(readFileSync(fileOf(brain, SLUG), 'utf8').endsWith('\n\n<!-- timeline -->\n')).toBe(true);

      // First tag re-renders the canonical file via unreadPageFile -> segmentedExportMarkdown.
      const tag1 = await brain.call('add_tag', { slug: SLUG, tag: 'reviewed' });
      expect(tag1.receipt?.state ?? tag1.state).toBe('committed');
      expect(readFileSync(fileOf(brain, SLUG), 'utf8').endsWith('\n\n<!-- timeline -->\n')).toBe(true);

      // Second tag and follow-up section append MUST NOT fail with source_changed, and must preserve the sentinel.
      const tag2 = await brain.call('add_tag', { slug: SLUG, tag: 'second' });
      expect(tag2.receipt?.state ?? tag2.state).toBe('committed');
      const appendSection = await brain.call('append_page', { slug: SLUG, text: '\n\n## Follow-up\n\nMore notes.' });
      expect(appendSection.receipt?.state ?? appendSection.state).toBe('committed');
      expect(readFileSync(fileOf(brain, SLUG), 'utf8').endsWith('\n\n<!-- timeline -->\n')).toBe(true);

      const untag = await brain.call('remove_tag', { slug: SLUG, tag: 'reviewed' });
      expect(untag.receipt?.state ?? untag.state).toBe('committed');

      const disk = readFileSync(fileOf(brain, SLUG), 'utf8');
      expect(disk.endsWith('\n\n<!-- timeline -->\n')).toBe(true);
      const parsed = parseMarkdown(disk, `${SLUG}.md`);
      expect(parsed.timeline).toBe('');
      expect(parsed.compiled_truth).toContain('## Timeline');
      expect(parsed.compiled_truth).toContain('Acme Example founded');
      expect(parsed.compiled_truth).toContain('## Follow-up');
      expect(parsed.compiled_truth).toContain('More notes.');
      expect(parsed.tags).toEqual(['second']);
    }, 300_000);
  });
}

describe('StreamedTruthSentinelTracker grammar parity with needsEmptyTimelineSentinel', () => {
  const SAMPLES: Array<[string, string]> = [
    ['empty string', ''],
    ['plain prose', 'Hello world.\n\nSecond paragraph.'],
    ['heading on first line (no prefix)', '## Timeline\n\n- 2024-01-01: Founded'],
    ['dated ## Timeline after prose', 'Intro.\n\n## Timeline\n\n- **2024-01-01** | board — Founded'],
    ['dated ## History after prose', 'Intro.\n\n## History\n\n* 2023-05-01: Event\n  continuation line'],
    ['dated ## Timeline followed by next H2', 'Intro.\n\n## Timeline\n\n- 2024-01-01: A\n\n## Notes\n\nProse.'],
    ['prose ## History (not dated bullets)', 'Intro.\n\n## History\n\nJust prose text.'],
    ['mixed ## Timeline (disqualified by prose)', 'Intro.\n\n## Timeline\n\n- 2024-01-01: A\nNot a bullet'],
    ['first ## Timeline disqualified, second ## History valid', 'Intro.\n\n## Timeline\n\nProse.\n\n## History\n\n- 2024-01-01: Real'],
    ['## Timeline inside closed code fence', 'Intro.\n\n```md\n## Timeline\n\n- 2024-01-01: Quoted\n```'],
    ['## Timeline inside unclosed tilde fence', 'Intro.\n\n~~~\n## Timeline\n\n- 2024-01-01: Quoted'],
    ['existing <!-- timeline --> outside fence suppresses empty sentinel', 'Intro.\n\n## Timeline\n\n- 2024-01-01: A\n\n## Notes\n\n<!-- timeline -->'],
    ['existing <!--timeline--> compact marker suppresses sentinel', 'Intro.\n\n## Timeline\n\n- 2024-01-01: A\n\n## Notes\n\n<!--timeline-->'],
    ['existing --- timeline --- marker suppresses sentinel', 'Intro.\n\n## Timeline\n\n- 2024-01-01: A\n\n## Notes\n\n---   timeline   ---'],
    ['existing --- before ## Timeline suppresses sentinel', 'Intro.\n\n## Timeline\n\n- 2024-01-01: A\n\n## Notes\n\n---\n\n## Timeline'],
    ['quoted <!-- timeline --> inside closed fence still needs sentinel', 'Intro.\n\n```\n<!-- timeline -->\n```\n\n## Timeline\n\n- 2024-01-01: A'],
    ['quoted <!-- timeline --> inside unclosed fence suppresses sentinel', 'Intro.\n\n## Timeline\n\n- 2024-01-01: A\n\n## Notes\n\n```\n<!-- timeline -->'],
    ['quoted <!-- timeline --> inside mispaired fence suppresses sentinel', 'Intro.\n\n## Timeline\n\n- 2024-01-01: A\n\n## Notes\n\n```ts\n<!-- timeline -->\n```js\n```'],
    ['backtick in backtick info string is not a fence opener', 'Intro.\n\n```a`b\n<!-- timeline -->\n```\n\n## Timeline\n\n- 2024-01-01: A'],
    ['long whitespace and star runs past 512 chars + CRLF + multi-byte UTF-8', `Intro café — 日本語\r\n\r\n##${' '.repeat(600)}History\r\n\r\n-${' '.repeat(600)}${'*'.repeat(600)}2024-01-01: Event 🚀 ${'x'.repeat(2000)}\r\n${' '.repeat(600)}wrapped line\r\n`],
    ['long fence info string with late backtick past 64 chars', `Intro.\n\n\`\`\`${'a'.repeat(200)}\`\n<!-- timeline -->\n\`\`\`\n\n## Timeline\n\n- 2024-01-01: A`],
    ['trailing CR on fence closer', 'Intro.\r\n\r\n```\r\n<!-- timeline -->\r\n```\r\n\r\n## Timeline\r\n\r\n- 2024-01-01: A\r\n'],
    ['indented fence toggle inside disqualified candidate', 'Intro.\n\n## Timeline\n\n- 2024-01-01: First\n  ```\nNot a bullet\n\n## History\n\n- 2024-02-01: Inside fence'],
  ];

  test('matches needsEmptyTimelineSentinel across all samples and arbitrary chunk sizes (1, 3, 7, 64, full)', () => {
    for (const [label, body] of SAMPLES) {
      const expected = needsEmptyTimelineSentinel(body);
      const buf = Buffer.from(body, 'utf8');
      for (const step of [1, 3, 7, 64, Math.max(1, buf.length)]) {
        const tracker = new StreamedTruthSentinelTracker();
        for (let offset = 0; offset < buf.length; offset += step) {
          tracker.push(buf.subarray(offset, Math.min(buf.length, offset + step)));
        }
        expect({ label, step, got: tracker.finish() }).toEqual({ label, step, got: expected });
      }
    }
  });
});
