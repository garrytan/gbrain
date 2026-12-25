/**
 * Acceptance tests for #7738 trailing empty `<!-- timeline -->` sentinel parity
 * on >1 MiB segmented pages whose compiled truth carries a bare dated
 * `## Timeline` or `## History` section and whose timeline is empty.
 *
 * Covers:
 * 1. `segmentedExportMarkdown` and `segmentedMarkdownDocument` (trusted + remote),
 *    `get_page` markdown view, and `streamSegmentedGet` match inline
 *    `serializeMarkdown` / `inlineExportMarkdown` byte-for-byte.
 * 2. `runExport` -> `importFromFile` round-trip preserves dated `## Timeline` /
 *    `## History` sections inside `compiled_truth` without splitting into
 *    `timeline` or drifting `content_hash`.
 * 3. Managed write-through `add_tag` on a >1 MiB segmented page with a dated
 *    `## Timeline` or `## History` section and empty timeline keeps the trailing
 *    sentinel on disk so subsequent `add_tag`, `remove_tag`, `edit_page`, and
 *    `append_page` writes succeed without false `source_changed` lockout.
 * 4. Baseline invariants: pages with non-empty timeline entries and plain prose
 *    pages (including prose-only `## History` and fenced `## Timeline`) keep
 *    exact rendering, export -> import parity, and tag/edit writes without
 *    spurious extra sentinels.
 *
 * Runs on PGLite always, and on PostgreSQL when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import { importFromContent, importFromFile } from '../src/core/import-file.ts';
import {
  exportBodyLedger,
  inlineExportMarkdown,
  readExportPage,
  readExportWithdrawals,
  segmentedExportHead,
  segmentedExportMarkdown,
} from '../src/core/export-snapshot.ts';
import { PAGE_INLINE_MAX_BYTES, readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { materializeSegmentedBody } from '../src/core/page-body/ingest.ts';
import { openSegmentedBody } from '../src/core/page-body/read-range.ts';
import { markdownDigest, markdownHead, segmentedMarkdownDocument, type ViewAudience } from '../src/core/page-window/segmented.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { formatGetPage, streamSegmentedGet } from '../src/cli/page-render.ts';
import { runExport } from '../src/commands/export.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const getPage = operations.find(o => o.name === 'get_page')!;
const noopLogger = { info() {}, warn() {}, error() {} };
const EMPTY_SENTINEL_TAIL = '\n\n<!-- timeline -->\n';
const SEGMENTED_PADDING_BYTES = PAGE_INLINE_MAX_BYTES + 80 * 1024;

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function countLines(text: string): number {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length === 0) return 0;
  let nl = 0;
  for (let i = bytes.indexOf(0x0a); i !== -1; i = bytes.indexOf(0x0a, i + 1)) nl++;
  return nl + (bytes[bytes.length - 1] === 0x0a ? 0 : 1);
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) count++;
  return count;
}

function paddingSection(tag: string, marker: string): string {
  const lines: string[] = [
    `## Background notes for ${tag}`,
    '',
    marker,
    '',
  ];
  let bytes = Buffer.byteLength(lines.join('\n'), 'utf8');
  let i = 0;
  let section = 1;
  while (bytes < SEGMENTED_PADDING_BYTES) {
    if (i > 0 && i % 1500 === 0) {
      const heading = `## Notes part ${section++} for ${tag}`;
      lines.push('', heading, '');
      bytes += heading.length + 3;
    }
    const line = `Paragraph ${String(i).padStart(5, '0')}: Alice Example reviewed Acme Example architecture notes for ${tag} across multi-segment storage.`;
    lines.push(line);
    bytes += line.length + 1;
    i++;
  }
  return lines.join('\n');
}

function buildDatedTimelinePage(title: string, tag: string, marker: string): string {
  return [
    '---',
    'type: person',
    `title: ${title}`,
    '---',
    '',
    `# ${title}`,
    '',
    paddingSection(tag, marker),
    '',
    '## Timeline highlights',
    '',
    '- 2024-01-15: Joined Acme Example platform engineering',
    '- 2025-03-20: Led multi-segment storage rollout',
    '',
    '## Closing notes',
    '',
    'Follow-up architectural notes remain in compiled truth.',
    '',
    '<!-- timeline -->',
    '',
  ].join('\n');
}

function buildDatedHistoryPage(title: string, tag: string, marker: string): string {
  return [
    '---',
    'type: person',
    `title: ${title}`,
    '---',
    '',
    `# ${title}`,
    '',
    paddingSection(tag, marker),
    '',
    '## History',
    '',
    '- **2022-04-01**: Founded Acme Example research group',
    '- **2024-09-12**: Published storage durability report',
    '',
    '<!-- timeline -->',
    '',
  ].join('\n');
}

function buildRealTimelinePage(title: string, tag: string, marker: string): string {
  return [
    '---',
    'type: person',
    `title: ${title}`,
    '---',
    '',
    `# ${title}`,
    '',
    paddingSection(tag, marker),
    '',
    '## Timeline highlights',
    '',
    '- 2024-02-10: Authored Acme Example specification',
    '',
    '<!-- timeline -->',
    '',
    '## Timeline',
    '',
    '- **2025-10-01** | manual — Recorded verified milestone for Acme Example',
    '',
  ].join('\n');
}

function buildPlainProsePage(title: string, tag: string, marker: string): string {
  return [
    '---',
    'type: person',
    `title: ${title}`,
    '---',
    '',
    `# ${title}`,
    '',
    paddingSection(tag, marker),
    '',
    '## History',
    '',
    'Acme Example began as a small engineering workshop and evolved steadily in narrative prose without dated bullets.',
    '',
    '## Example syntax',
    '',
    '```markdown',
    '## Timeline',
    '- 2024-01-01: Quoted example inside a fenced code block',
    '```',
    '',
  ].join('\n');
}

const SLUG_RENDER_TIMELINE = 'people/render-dated-timeline';
const SLUG_RENDER_HISTORY = 'people/render-dated-history';
const SLUG_BASELINE_REAL_TIMELINE = 'people/baseline-real-timeline';
const SLUG_BASELINE_PLAIN_PROSE = 'people/baseline-plain-prose';

const SLUG_MANAGED_TIMELINE = 'people/managed-dated-timeline';
const SLUG_MANAGED_HISTORY = 'people/managed-dated-history';
const SLUG_MANAGED_REAL_TIMELINE = 'people/managed-real-timeline';
const SLUG_MANAGED_PLAIN_PROSE = 'people/managed-plain-prose';

const MARKER_MANAGED_TIMELINE = 'Editable status marker for managed-timeline: initial-alpha-state.';
const MARKER_MANAGED_HISTORY = 'Editable status marker for managed-history: initial-beta-state.';
const MARKER_MANAGED_REAL_TIMELINE = 'Editable status marker for managed-real-timeline: initial-gamma-state.';
const MARKER_MANAGED_PLAIN_PROSE = 'Editable status marker for managed-plain-prose: initial-delta-state.';

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const { log, error } = console;
  const exit = process.exit;
  const messages: string[] = [];
  console.log = console.error = (...args: unknown[]) => { messages.push(args.join(' ')); };
  process.exit = ((code: number) => { throw new Error(`EXIT:${code} ${messages.join('\n')}`); }) as never;
  try {
    return await fn();
  } finally {
    console.log = log;
    console.error = error;
    process.exit = exit;
  }
}

async function readStoredState(engine: BrainEngine, slug: string, sourceId = 'default') {
  const [row] = await engine.executeRaw<{
    id: number | string;
    body_storage: string;
    body_bytes: string | null;
    content_hash: string;
    compiled_truth: string | null;
    timeline: string | null;
  }>(
    'SELECT id, body_storage, body_bytes::text AS body_bytes, content_hash, compiled_truth, timeline FROM pages WHERE source_id=$1 AND slug=$2',
    [sourceId, slug],
  );
  if (!row) throw new Error(`Missing page ${sourceId}:${slug}`);
  const id = Number(row.id);
  const body = row.body_storage === 'segmented'
    ? await materializeSegmentedBody(engine, id, sourceId)
    : { compiled_truth: row.compiled_truth ?? '', timeline: row.timeline ?? '' };
  const [manifest] = await engine.executeRaw<{ truth_rows: number; timeline_rows: number }>(
    `SELECT
       count(*) FILTER (WHERE region='truth' AND gen_to IS NULL)::int AS truth_rows,
       count(*) FILTER (WHERE region='timeline' AND gen_to IS NULL)::int AS timeline_rows
     FROM page_body_manifest WHERE page_id=$1`,
    [id],
  );
  const [tlEntries] = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM timeline_entries WHERE page_id=$1',
    [id],
  );
  return {
    id,
    bodyStorage: row.body_storage,
    bodyBytes: Number(row.body_bytes ?? 0),
    contentHash: row.content_hash,
    compiledTruth: body.compiled_truth,
    timeline: body.timeline ?? '',
    truthSegments: Number(manifest?.truth_rows ?? 0),
    timelineSegments: Number(manifest?.timeline_rows ?? 0),
    timelineEntries: Number(tlEntries?.n ?? 0),
  };
}

async function renderSegmentedExport(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<string> {
  const [row] = await engine.executeRaw<{ id: string }>(
    'SELECT id::text AS id FROM pages WHERE source_id=$1 AND slug=$2',
    [sourceId, slug],
  );
  const withdrawals = await readExportWithdrawals(engine, sourceId);
  const snapshot = await readExportPage(engine, { id: row!.id, source_id: sourceId, slug }, withdrawals);
  const chunks: Buffer[] = [];
  for await (const piece of segmentedExportMarkdown(engine, snapshot.page, exportBodyLedger(slug, withdrawals), segmentedExportHead(snapshot))) {
    chunks.push(typeof piece === 'string' ? Buffer.from(piece, 'utf8') : Buffer.from(piece));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function renderInlineExport(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<string> {
  const [row] = await engine.executeRaw<{ id: string }>(
    'SELECT id::text AS id FROM pages WHERE source_id=$1 AND slug=$2',
    [sourceId, slug],
  );
  const withdrawals = await readExportWithdrawals(engine, sourceId);
  const snapshot = await readExportPage(engine, { id: row!.id, source_id: sourceId, slug }, withdrawals);
  return inlineExportMarkdown(snapshot);
}

async function renderSegmentedDoc(engine: BrainEngine, slug: string, audience: ViewAudience, sourceId = 'default') {
  const snapshot = (await engine.readPageSnapshot(slug, { sourceId }))!;
  const body = await openSegmentedBody(engine, {
    pageId: snapshot.page.id,
    ledger: { withdrawals: snapshot.withdrawals, ...(snapshot.globalPurges ? { globalPurges: snapshot.globalPurges } : {}), ...(snapshot.globalWithdrawals ? { globalWithdrawals: snapshot.globalWithdrawals } : {}) },
    pin: { revision: snapshot.revision, generation: snapshot.bodyGeneration },
  });
  const doc = await segmentedMarkdownDocument(engine, body, markdownHead(snapshot.page, snapshot.tags), audience);
  const parts: Buffer[] = [];
  for await (const chunk of doc.stream()) parts.push(chunk);
  const text = Buffer.concat(parts).toString('utf8');
  const digest = await markdownDigest(doc, snapshot.revision, audience);
  const totalLines = await doc.totalLines();
  const tailBytes = await doc.bytes(Math.max(0, doc.total - 32), 32);
  const tailFrom = await doc.from(Math.max(0, doc.total - 25), 64);
  return { text, total: doc.total, totalLines, digest, tailBytes: tailBytes.text, tailFrom: tailFrom.text };
}

for (const backend of testBackends()) {
  describe(`segmented export empty timeline sentinel (${backend})`, () => {
    let inlineEngine: BrainEngine;
    let segmentedEngine: BrainEngine;
    let reimportEngine: BrainEngine;
    let managedEngine: BrainEngine;
    let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>> | null = null;
    const closers: Array<() => Promise<void>> = [];
    let workDir = '';
    let managedRoot = '';
    let managedSourceId = '';
    let managedCli!: LocalRegistration;
    let managedEnv: Record<string, string | undefined> = {};

    const readCtx = (engine: BrainEngine, remote: boolean): OperationContext => ({
      engine,
      config: { engine: backend, embedding_disabled: true } as unknown as GBrainConfig,
      logger: noopLogger,
      dryRun: false,
      remote,
      sourceId: 'default',
      ...(remote ? {
        transport: 'http',
        auth: {
          token: 'fixture',
          clientId: 'sentinel-parity-client',
          principal: { kind: 'oauth_client', id: 'sentinel-parity-client' },
          scopes: ['read'],
          sourceId: 'default',
          allowedSources: ['default'],
        },
      } : {}),
    } as unknown as OperationContext);

    const managedCall = async (name: string, params: Record<string, unknown>): Promise<{ isError: boolean; body: Record<string, any> }> => {
      const request = { request_id: randomUUID(), ...params };
      return withEnv(managedEnv, async () => {
        for (let replay = 0; ; replay++) {
          const response = await withVerifiedLocalRegistration(managedEngine, managedCli, () => dispatchToolCall(managedEngine, name, request, {
            remote: false,
            config: { engine: backend, embedding_disabled: true },
            sourceId: managedSourceId,
            writeWaitMs: 30_000,
            logger: noopLogger,
          }));
          const body = JSON.parse((response.content[0] as { text: string }).text) as Record<string, any>;
          if ((body.write_error ?? body.code) !== 'write_pending' || replay >= 20) {
            return { isError: response.isError === true, body };
          }
          await Bun.sleep(body.write_request?.retry_after_ms ?? 500);
        }
      });
    };

    beforeAll(async () => {
      workDir = mkdtempSync(join(tmpdir(), `gbrain-seg-empty-tl-${backend}-`));
      const openFresh = async (): Promise<BrainEngine> => {
        if (backend === 'postgres') {
          pgTemplate ??= await persistencePostgresTemplate(requirePostgresTestDatabase());
          const cloned = await pgTemplate.clone();
          closers.push(cloned.close);
          return cloned.engine;
        }
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        closers.push(() => lite.disconnect());
        return lite;
      };

      inlineEngine = await openFresh();
      segmentedEngine = await openFresh();
      reimportEngine = await openFresh();
      managedEngine = await openFresh();

      await inlineEngine.setConfig('pages.segmented_storage', 'off');
      await segmentedEngine.setConfig('pages.segmented_storage', 'on');
      await reimportEngine.setConfig('pages.segmented_storage', 'on');

      const seedPages: Array<[string, string]> = [
        [SLUG_RENDER_TIMELINE, buildDatedTimelinePage('Alice Example Timeline', 'render-timeline', 'Marker render timeline.')],
        [SLUG_RENDER_HISTORY, buildDatedHistoryPage('Alice Example History', 'render-history', 'Marker render history.')],
        [SLUG_BASELINE_REAL_TIMELINE, buildRealTimelinePage('Alice Example Real Timeline', 'baseline-real', 'Marker baseline real timeline.')],
        [SLUG_BASELINE_PLAIN_PROSE, buildPlainProsePage('Alice Example Plain Prose', 'baseline-plain', 'Marker baseline plain prose.')],
      ];

      for (const [slug, markdown] of seedPages) {
        await importFromContent(inlineEngine, slug, markdown, { sourceId: 'default', noEmbed: true });
        await importFromContent(segmentedEngine, slug, markdown, { sourceId: 'default', noEmbed: true });
      }

      managedRoot = join(workDir, 'managed-repo');
      mkdirSync(join(managedRoot, 'people'), { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: managedRoot });
      managedSourceId = `managed-${backend}-${randomUUID().slice(0, 8)}`;
      managedEnv = {
        GBRAIN_HOME: join(workDir, 'home'),
        GBRAIN_AUDIT_DIR: join(workDir, 'audit'),
        OPENAI_API_KEY: undefined,
        VOYAGE_API_KEY: undefined,
        ANTHROPIC_API_KEY: undefined,
      };

      await withEnv(managedEnv, async () => {
        await managedEngine.setConfig('pages.segmented_storage', 'on');
        await managedEngine.setConfig('sync.write_through', 'true');
        await managedEngine.setConfig('mentions.auto_link', 'off');
        await managedEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await managedEngine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [managedSourceId, managedRoot]);
        await claimWorktree(managedEngine, managedSourceId, managedRoot);
        const seedCtx = {
          engine: managedEngine,
          sourceId: managedSourceId,
          remote: false as const,
          config: { engine: backend, embedding_disabled: true } as unknown as GBrainConfig,
          dryRun: false,
          logger: noopLogger,
        } as OperationContext;
        const managedSeeds: Array<[string, string]> = [
          [SLUG_MANAGED_TIMELINE, buildDatedTimelinePage('Alice Example Managed Timeline', 'managed-timeline', MARKER_MANAGED_TIMELINE)],
          [SLUG_MANAGED_HISTORY, buildDatedHistoryPage('Alice Example Managed History', 'managed-history', MARKER_MANAGED_HISTORY)],
          [SLUG_MANAGED_REAL_TIMELINE, buildRealTimelinePage('Alice Example Managed Real Timeline', 'managed-real', MARKER_MANAGED_REAL_TIMELINE)],
          [SLUG_MANAGED_PLAIN_PROSE, buildPlainProsePage('Alice Example Managed Plain Prose', 'managed-plain', MARKER_MANAGED_PLAIN_PROSE)],
        ];
        for (const [slug, markdown] of managedSeeds) {
          const request_id = randomUUID();
          for (let replay = 0; ; replay++) {
            try { await submitPageMutation(seedCtx, { operation: 'put_page', params: { slug, content: markdown, request_id } }); break; }
            catch (error) {
              if ((error as { code?: string }).code !== 'write_pending' || replay >= 20) throw error;
              await Bun.sleep(250);
            }
          }
        }
        await disposePersistenceConsumer(managedEngine);
        await managedEngine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        managedCli = await registerLocalWriter(managedEngine, 'cli');
      });
    }, 300_000);

    afterAll(async () => {
      await withEnv(managedEnv, async () => {
        if (managedEngine) await disposePersistenceConsumer(managedEngine);
        for (const close of closers) await close();
        await pgTemplate?.dispose();
      });
      if (workDir) rmSync(workDir, { recursive: true, force: true });
    }, 120_000);

    test('segmentedExportMarkdown preserves trailing empty timeline sentinel for >1 MiB dated ## Timeline and ## History pages', async () => {
      for (const slug of [SLUG_RENDER_TIMELINE, SLUG_RENDER_HISTORY]) {
        const inlineState = await readStoredState(inlineEngine, slug);
        const segState = await readStoredState(segmentedEngine, slug);
        expect(inlineState.bodyStorage).toBe('inline');
        expect(segState.bodyStorage).toBe('segmented');
        expect(segState.bodyBytes).toBeGreaterThan(PAGE_INLINE_MAX_BYTES);
        expect(segState.truthSegments).toBeGreaterThanOrEqual(3);
        expect(segState.timelineSegments).toBe(0);
        expect(segState.timeline).toBe('');

        const inlinePage = (await inlineEngine.getPage(slug, { sourceId: 'default' }))!;
        const inlineTags = await inlineEngine.getTags(slug, { sourceId: 'default' });
        const expectedMarkdown = await renderInlineExport(inlineEngine, slug);
        expect(expectedMarkdown).toBe(serializePageToMarkdown(inlinePage, inlineTags));
        expect(expectedMarkdown.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);

        const segmentedMarkdown = await renderSegmentedExport(segmentedEngine, slug);
        expect(segmentedMarkdown.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);
        expect(sha256(segmentedMarkdown)).toBe(sha256(expectedMarkdown));

        const reparsed = parseMarkdown(segmentedMarkdown, `${slug}.md`);
        expect(reparsed.timeline).toBe('');
        expect(reparsed.compiled_truth).toBe(segState.compiledTruth);
      }
    }, 120_000);

    test('segmentedMarkdownDocument, get_page markdown view, and streamSegmentedGet preserve trailing empty timeline sentinel', async () => {
      for (const slug of [SLUG_RENDER_TIMELINE, SLUG_RENDER_HISTORY]) {
        const expectedMarkdown = await renderInlineExport(inlineEngine, slug);
        const expectedBytes = Buffer.byteLength(expectedMarkdown, 'utf8');
        const expectedLines = countLines(expectedMarkdown);
        const expectedSha = sha256(expectedMarkdown);
        expect(expectedMarkdown.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);

        for (const audience of ['trusted', 'remote'] as const) {
          const rendered = await renderSegmentedDoc(segmentedEngine, slug, audience);
          expect(rendered.text.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);
          expect(sha256(rendered.text)).toBe(expectedSha);
          expect(rendered.total).toBe(expectedBytes);
          expect(rendered.totalLines).toBe(expectedLines);
          expect(rendered.digest).toEqual({ total_bytes: expectedBytes, total_lines: expectedLines, sha256: expectedSha });
          expect(rendered.tailBytes.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);
          expect(rendered.tailFrom.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);
        }

        for (const remote of [false, true]) {
          const inlineWin = await getPage.handler(readCtx(inlineEngine, remote), {
            slug,
            body: 'window',
            view: 'markdown',
            bytes: { offset: Math.max(0, expectedBytes - 64), length: 256 },
          }) as Record<string, any>;
          const segWin = await getPage.handler(readCtx(segmentedEngine, remote), {
            slug,
            body: 'window',
            view: 'markdown',
            bytes: { offset: Math.max(0, expectedBytes - 64), length: 256 },
          }) as Record<string, any>;
          expect(segWin.size.total_bytes).toBe(inlineWin.size.total_bytes);
          expect(segWin.size.total_lines).toBe(inlineWin.size.total_lines);
          expect(segWin.size.sha256).toBe(inlineWin.size.sha256);
          expect(segWin.window.text).toBe(inlineWin.window.text);
          expect(segWin.window.text).toContain(EMPTY_SENTINEL_TAIL);
          if (!remote) expect(segWin.window.text.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);
        }

        let refused: unknown;
        try {
          await getPage.handler(readCtx(segmentedEngine, false), { slug });
        } catch (err) {
          refused = err;
        }
        expect(refused).toBeInstanceOf(OperationError);
        expect((refused as OperationError).code).toBe('page_body_segmented');
        const streamed: string[] = [];
        expect(await streamSegmentedGet(segmentedEngine, { slug }, refused, async piece => { streamed.push(piece); })).toBe(true);
        const inlineCli = formatGetPage(await getPage.handler(readCtx(inlineEngine, false), { slug }) as Record<string, any>);
        expect(streamed.join('').endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);
        expect(sha256(streamed.join(''))).toBe(sha256(inlineCli));
      }
    }, 120_000);

    test('export -> import round-trip preserves dated ## Timeline and ## History sections in truth without drift', async () => {
      const exportDir1 = join(workDir, `export-dated-1-${randomUUID().slice(0, 8)}`);
      const exportDir2 = join(workDir, `export-dated-2-${randomUUID().slice(0, 8)}`);
      await quietly(() => runExport(segmentedEngine, ['--dir', exportDir1, '--source', 'default', '--slug-prefix', 'people/render-']));
      expect(readFileSync(join(exportDir1, '.gbrain-export-status'), 'utf8').endsWith('COMPLETE\n')).toBe(true);

      const bodyPolicy = await readPageBodyPolicy(reimportEngine);
      for (const slug of [SLUG_RENDER_TIMELINE, SLUG_RENDER_HISTORY]) {
        const before = await readStoredState(segmentedEngine, slug);
        const expectedMarkdown = await renderInlineExport(inlineEngine, slug);
        const exportedPath = join(exportDir1, `${slug}.md`);
        const exportedText = readFileSync(exportedPath, 'utf8');

        const imported = await quietly(() => importFromFile(reimportEngine, exportedPath, `${slug}.md`, { sourceId: 'default', noEmbed: true, bodyPolicy }));
        expect(imported.error ?? null).toBeNull();
        expect(imported.status).toBe('imported');

        const after = await readStoredState(reimportEngine, slug);
        expect(after.bodyStorage).toBe('segmented');
        expect(after.timeline).toBe('');
        expect(after.timelineEntries).toBe(0);
        expect(after.compiledTruth).toBe(before.compiledTruth);
        expect(after.contentHash).toBe(before.contentHash);
        expect(exportedText.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);
        expect(sha256(exportedText)).toBe(sha256(expectedMarkdown));
      }

      await quietly(() => runExport(reimportEngine, ['--dir', exportDir2, '--source', 'default', '--slug-prefix', 'people/render-']));
      expect(readFileSync(join(exportDir2, '.gbrain-export-status'), 'utf8').endsWith('COMPLETE\n')).toBe(true);
      for (const slug of [SLUG_RENDER_TIMELINE, SLUG_RENDER_HISTORY]) {
        const firstBytes = readFileSync(join(exportDir1, `${slug}.md`), 'utf8');
        const secondBytes = readFileSync(join(exportDir2, `${slug}.md`), 'utf8');
        expect(sha256(secondBytes)).toBe(sha256(firstBytes));
      }
    }, 180_000);

    test('managed write-through add_tag on >1 MiB dated ## Timeline page does not lock out subsequent tag, edit, or append writes with source_changed', async () => {
      const filePath = join(managedRoot, `${SLUG_MANAGED_TIMELINE}.md`);
      const initial = await readStoredState(managedEngine, SLUG_MANAGED_TIMELINE, managedSourceId);
      expect(initial.bodyStorage).toBe('segmented');
      expect(initial.bodyBytes).toBeGreaterThan(PAGE_INLINE_MAX_BYTES);
      expect(initial.timeline).toBe('');
      expect(existsSync(filePath)).toBe(true);
      expect(readFileSync(filePath, 'utf8').endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);

      const tag1 = await managedCall('add_tag', { slug: SLUG_MANAGED_TIMELINE, tag: 'reviewed' });
      expect({ isError: tag1.isError, status: tag1.body.status, error: tag1.body.error }).toEqual({
        isError: false,
        status: 'ok',
        error: undefined,
      });

      // Second tag write exercises segmentedFileMatches against the file Tag #1 wrote.
      const tag2 = await managedCall('add_tag', { slug: SLUG_MANAGED_TIMELINE, tag: 'verified' });
      expect({ isError: tag2.isError, status: tag2.body.status, error: tag2.body.error }).toEqual({
        isError: false,
        status: 'ok',
        error: undefined,
      });

      const afterTagFile = readFileSync(filePath, 'utf8');
      expect(afterTagFile.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);
      expect(parseMarkdown(afterTagFile, `${SLUG_MANAGED_TIMELINE}.md`).timeline).toBe('');

      const untag = await managedCall('remove_tag', { slug: SLUG_MANAGED_TIMELINE, tag: 'reviewed' });
      expect({ isError: untag.isError, status: untag.body.status, error: untag.body.error }).toEqual({
        isError: false,
        status: 'ok',
        error: undefined,
      });

      const beforeEdit = await managedCall('get_page', { slug: SLUG_MANAGED_TIMELINE, body: 'none' });
      const edited = await managedCall('edit_page', {
        slug: SLUG_MANAGED_TIMELINE,
        expected_revision: beforeEdit.body.revision,
        edits: [{
          old_text: MARKER_MANAGED_TIMELINE,
          new_text: 'Editable status marker for managed-timeline: updated-alpha-state.',
        }],
      });
      expect({ isError: edited.isError, status: edited.body.status, error: edited.body.error }).toEqual({
        isError: false,
        status: 'created_or_updated',
        error: undefined,
      });

      const appended = await managedCall('append_page', {
        slug: SLUG_MANAGED_TIMELINE,
        text: 'Appended paragraph verifying post-tag write continuity.',
      });
      expect({ isError: appended.isError, status: appended.body.receipt?.status ?? appended.body.status, error: appended.body.error }).toEqual({
        isError: false,
        status: 'created_or_updated',
        error: undefined,
      });

      const tag3 = await managedCall('add_tag', { slug: SLUG_MANAGED_TIMELINE, tag: 'post-append' });
      expect({ isError: tag3.isError, status: tag3.body.status, error: tag3.body.error }).toEqual({
        isError: false,
        status: 'ok',
        error: undefined,
      });

      const finalState = await readStoredState(managedEngine, SLUG_MANAGED_TIMELINE, managedSourceId);
      expect(finalState.bodyStorage).toBe('segmented');
      expect(finalState.timeline).toBe('');
      expect(finalState.compiledTruth).toContain('updated-alpha-state.');
      expect(finalState.compiledTruth).toContain('## Timeline highlights');
      expect(finalState.compiledTruth).toContain('Appended paragraph verifying post-tag write continuity.');
      const finalFile = readFileSync(filePath, 'utf8');
      expect(finalFile.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);
      const finalMeta = await managedCall('get_page', { slug: SLUG_MANAGED_TIMELINE, body: 'none' });
      expect(finalMeta.body.tags).toEqual(['post-append', 'verified']);
    }, 180_000);

    test('managed write-through add_tag on >1 MiB dated ## History page does not lock out subsequent edit or tag writes with source_changed', async () => {
      const filePath = join(managedRoot, `${SLUG_MANAGED_HISTORY}.md`);
      const initial = await readStoredState(managedEngine, SLUG_MANAGED_HISTORY, managedSourceId);
      expect(initial.bodyStorage).toBe('segmented');
      expect(initial.bodyBytes).toBeGreaterThan(PAGE_INLINE_MAX_BYTES);
      expect(initial.timeline).toBe('');
      expect(existsSync(filePath)).toBe(true);
      expect(readFileSync(filePath, 'utf8').endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);

      const tag1 = await managedCall('add_tag', { slug: SLUG_MANAGED_HISTORY, tag: 'reviewed' });
      expect({ isError: tag1.isError, status: tag1.body.status, error: tag1.body.error }).toEqual({
        isError: false,
        status: 'ok',
        error: undefined,
      });

      // Subsequent edit_page exercises segmentedFileMatches immediately after a single tag write.
      const beforeEdit = await managedCall('get_page', { slug: SLUG_MANAGED_HISTORY, body: 'none' });
      const edited = await managedCall('edit_page', {
        slug: SLUG_MANAGED_HISTORY,
        expected_revision: beforeEdit.body.revision,
        edits: [{
          old_text: MARKER_MANAGED_HISTORY,
          new_text: 'Editable status marker for managed-history: updated-beta-state.',
        }],
      });
      expect({ isError: edited.isError, status: edited.body.status, error: edited.body.error }).toEqual({
        isError: false,
        status: 'created_or_updated',
        error: undefined,
      });

      const tag2 = await managedCall('add_tag', { slug: SLUG_MANAGED_HISTORY, tag: 'post-edit' });
      expect({ isError: tag2.isError, status: tag2.body.status, error: tag2.body.error }).toEqual({
        isError: false,
        status: 'ok',
        error: undefined,
      });

      const untag = await managedCall('remove_tag', { slug: SLUG_MANAGED_HISTORY, tag: 'reviewed' });
      expect({ isError: untag.isError, status: untag.body.status, error: untag.body.error }).toEqual({
        isError: false,
        status: 'ok',
        error: undefined,
      });

      const finalState = await readStoredState(managedEngine, SLUG_MANAGED_HISTORY, managedSourceId);
      expect(finalState.bodyStorage).toBe('segmented');
      expect(finalState.timeline).toBe('');
      expect(finalState.compiledTruth).toContain('updated-beta-state.');
      expect(finalState.compiledTruth).toContain('## History');
      const finalFile = readFileSync(filePath, 'utf8');
      expect(finalFile.endsWith(EMPTY_SENTINEL_TAIL)).toBe(true);
      const finalMeta = await managedCall('get_page', { slug: SLUG_MANAGED_HISTORY, body: 'none' });
      expect(finalMeta.body.tags).toEqual(['post-edit']);
    }, 180_000);

    test('non-empty timeline and plain prose pages preserve exact rendering, export -> import parity, and tag/edit writes without spurious sentinels', async () => {
      // 1. Direct rendering parity for both baseline shapes.
      for (const [slug, expectedSentinelCount] of [
        [SLUG_BASELINE_REAL_TIMELINE, 1],
        [SLUG_BASELINE_PLAIN_PROSE, 0],
      ] as const) {
        const expectedMarkdown = await renderInlineExport(inlineEngine, slug);
        const expectedBytes = Buffer.byteLength(expectedMarkdown, 'utf8');
        const expectedLines = countLines(expectedMarkdown);
        const expectedSha = sha256(expectedMarkdown);
        expect(countOccurrences(expectedMarkdown, '<!-- timeline -->')).toBe(expectedSentinelCount);
        expect(expectedMarkdown.endsWith(EMPTY_SENTINEL_TAIL)).toBe(false);

        const segExport = await renderSegmentedExport(segmentedEngine, slug);
        expect(sha256(segExport)).toBe(expectedSha);
        expect(countOccurrences(segExport, '<!-- timeline -->')).toBe(expectedSentinelCount);
        expect(segExport.endsWith(EMPTY_SENTINEL_TAIL)).toBe(false);

        for (const audience of ['trusted', 'remote'] as const) {
          const doc = await renderSegmentedDoc(segmentedEngine, slug, audience);
          expect(sha256(doc.text)).toBe(expectedSha);
          expect(doc.total).toBe(expectedBytes);
          expect(doc.totalLines).toBe(expectedLines);
          expect(doc.digest).toEqual({ total_bytes: expectedBytes, total_lines: expectedLines, sha256: expectedSha });
          expect(countOccurrences(doc.text, '<!-- timeline -->')).toBe(expectedSentinelCount);
        }
      }

      // 2. Export -> import round-trip parity for both baseline shapes.
      const baselineExportDir = join(workDir, `export-baseline-${randomUUID().slice(0, 8)}`);
      await quietly(() => runExport(segmentedEngine, ['--dir', baselineExportDir, '--source', 'default', '--slug-prefix', 'people/baseline-']));
      expect(readFileSync(join(baselineExportDir, '.gbrain-export-status'), 'utf8').endsWith('COMPLETE\n')).toBe(true);

      const bodyPolicy = await readPageBodyPolicy(reimportEngine);
      for (const [slug, expectNonEmptyTimeline, expectedSentinelCount] of [
        [SLUG_BASELINE_REAL_TIMELINE, true, 1],
        [SLUG_BASELINE_PLAIN_PROSE, false, 0],
      ] as const) {
        const before = await readStoredState(segmentedEngine, slug);
        const exportedPath = join(baselineExportDir, `${slug}.md`);
        const exportedText = readFileSync(exportedPath, 'utf8');
        expect(countOccurrences(exportedText, '<!-- timeline -->')).toBe(expectedSentinelCount);
        expect(exportedText.endsWith(EMPTY_SENTINEL_TAIL)).toBe(false);

        const imported = await quietly(() => importFromFile(reimportEngine, exportedPath, `${slug}.md`, { sourceId: 'default', noEmbed: true, bodyPolicy }));
        expect(imported.error ?? null).toBeNull();
        expect(imported.status).toBe('imported');

        const after = await readStoredState(reimportEngine, slug);
        expect(after.bodyStorage).toBe('segmented');
        expect(after.compiledTruth).toBe(before.compiledTruth);
        expect(after.timeline).toBe(before.timeline);
        expect(after.timeline.length > 0).toBe(expectNonEmptyTimeline);
        expect(after.contentHash).toBe(before.contentHash);
      }

      // 3. Managed write-through tag -> tag -> edit -> untag for both baseline shapes.
      for (const [slug, oldMarker, newMarker, expectedSentinelCount, expectNonEmptyTimeline] of [
        [SLUG_MANAGED_REAL_TIMELINE, MARKER_MANAGED_REAL_TIMELINE, 'Editable status marker for managed-real-timeline: updated-gamma-state.', 1, true],
        [SLUG_MANAGED_PLAIN_PROSE, MARKER_MANAGED_PLAIN_PROSE, 'Editable status marker for managed-plain-prose: updated-delta-state.', 0, false],
      ] as const) {
        const filePath = join(managedRoot, `${slug}.md`);
        const tag1 = await managedCall('add_tag', { slug, tag: 'reviewed' });
        expect({ isError: tag1.isError, status: tag1.body.status, error: tag1.body.error }).toEqual({ isError: false, status: 'ok', error: undefined });

        const tag2 = await managedCall('add_tag', { slug, tag: 'verified' });
        expect({ isError: tag2.isError, status: tag2.body.status, error: tag2.body.error }).toEqual({ isError: false, status: 'ok', error: undefined });

        const beforeEdit = await managedCall('get_page', { slug, body: 'none' });
        const edited = await managedCall('edit_page', {
          slug,
          expected_revision: beforeEdit.body.revision,
          edits: [{ old_text: oldMarker, new_text: newMarker }],
        });
        expect({ isError: edited.isError, status: edited.body.status, error: edited.body.error }).toEqual({ isError: false, status: 'created_or_updated', error: undefined });

        const untag = await managedCall('remove_tag', { slug, tag: 'reviewed' });
        expect({ isError: untag.isError, status: untag.body.status, error: untag.body.error }).toEqual({ isError: false, status: 'ok', error: undefined });

        const finalState = await readStoredState(managedEngine, slug, managedSourceId);
        expect(finalState.bodyStorage).toBe('segmented');
        expect(finalState.compiledTruth).toContain(newMarker);
        expect(finalState.timeline.length > 0).toBe(expectNonEmptyTimeline);
        const finalFile = readFileSync(filePath, 'utf8');
        expect(countOccurrences(finalFile, '<!-- timeline -->')).toBe(expectedSentinelCount);
        expect(finalFile.endsWith(EMPTY_SENTINEL_TAIL)).toBe(false);
        const finalMeta = await managedCall('get_page', { slug, body: 'none' });
        expect(finalMeta.body.tags).toEqual(['verified']);
      }
    }, 240_000);
  });
}
