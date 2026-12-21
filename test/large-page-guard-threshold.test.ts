/**
 * Regression suite for large-page shrink & force-overwrite guard enforcement
 * when mcp.inline_body_bytes is configured below, equal to, or above the
 * 256 KB default (or set to invalid/unset values).
 *
 * Covers admission and preparation paths across put_page, put_pages,
 * commit_page_upload, capture, and force: true without expected_revision,
 * plus legitimate non-truncated replacements, allow_shrink: true, and
 * normal pages within the active threshold.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { DEFAULT_INLINE_BODY_BYTES, INLINE_BODY_BYTES_KEY } from '../src/core/ops/get-page-body.ts';
import { assertLargePageReplacement, effectiveLargePageThreshold } from '../src/core/persistence/large-page-guard.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const getPage = operations.find(op => op.name === 'get_page')!;
const putPage = operations.find(op => op.name === 'put_page')!;
const putPages = operations.find(op => op.name === 'put_pages')!;
const captureOp = operations.find(op => op.name === 'capture')!;
const beginUpload = operations.find(op => op.name === 'begin_page_upload')!;
const uploadPart = operations.find(op => op.name === 'upload_page_part')!;
const commitUpload = operations.find(op => op.name === 'commit_page_upload')!;

const noopLogger = { info() {}, warn() {}, error() {} };
const CLIENT_ID = 'client-inline-threshold-example';

let engine: PGLiteEngine;

const makeCtx = (remote: boolean, extra: Partial<OperationContext> = {}): OperationContext => ({
  engine,
  config: { engine: 'pglite', embedding_disabled: true } as GBrainConfig,
  logger: noopLogger,
  dryRun: false,
  remote,
  sourceId: 'default',
  ...(remote ? {
    transport: 'http' as const,
    auth: {
      token: 'fixture-token',
      clientId: CLIENT_ID,
      principal: { kind: 'oauth_client', id: CLIENT_ID },
      scopes: ['read', 'write'],
      sourceId: 'default',
      allowedSources: ['default'],
    },
    writeWaitMs: 30_000,
  } : {}),
  ...extra,
} as unknown as OperationContext);

const localCtx = (extra: Partial<OperationContext> = {}) => makeCtx(false, extra);
const remoteCtx = (extra: Partial<OperationContext> = {}) => makeCtx(true, extra);

async function expectRefusal(promise: Promise<unknown>): Promise<OperationError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OperationError) return error;
    throw error;
  }
  throw new Error('Expected OperationError refusal, but operation succeeded');
}

function makeMarkdownPage(title: string, targetBytes: number, marker = 'alpha'): string {
  const line = `- 2026-06-15 ${marker} record for acme-example with alice-example reviewing roadmap notes\n`;
  const count = Math.max(1, Math.ceil(targetBytes / Buffer.byteLength(line, 'utf8')));
  const body = `# ${title}\n\n` + line.repeat(count);
  return serializeMarkdown({}, body, '', { type: 'note', title, tags: ['example'] });
}

async function requestCountFor(slug: string): Promise<number> {
  const rows = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM persistence_requests WHERE slug = $1',
    [slug],
  );
  return Number(rows[0]?.n ?? 0);
}

async function seedPage(slug: string, content: string): Promise<{ revision: string; compiled_truth: string }> {
  await putPage.handler(localCtx(), { slug, content, force: true });
  const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  if (!snap) throw new Error(`Failed to seed ${slug}`);
  return { revision: snap.revision, compiled_truth: snap.page.compiled_truth };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
}, 30_000);

beforeEach(async () => {
  await disposePersistenceConsumer(engine);
  await resetPgliteState(engine);
  await engine.setConfig('pages.segmented_storage', 'off');
  await registerLocalWriter(engine, 'cli');
  await engine.executeRaw(
    `INSERT INTO oauth_clients(client_id,client_secret_hash,client_name,scope,source_id)
     VALUES($1,'fixture-hash','example-client','read write','default')`,
    [CLIENT_ID],
  );
});

describe('large-page guard with lowered mcp.inline_body_bytes (< 256 KB)', () => {
  const LOWER_THRESHOLD = 4096;

  test('put_page refuses windowed write-back at admission and reports active threshold', async () => {
    const slug = 'notes/windowed-put-example';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    const seeded = await seedPage(slug, makeMarkdownPage('Lowered threshold log', 20_000, 'v1'));
    const beforeReqs = await requestCountFor(slug);

    const read = await getPage.handler(remoteCtx(), { slug }) as Record<string, any>;
    expect(read.compiled_truth).toBeUndefined();
    expect(typeof read.window?.text).toBe('string');

    const truncated = serializeMarkdown(
      read.frontmatter ?? {},
      read.window.text.slice(0, 1500),
      '',
      { type: read.type ?? 'note', title: read.title ?? 'Lowered threshold log', tags: read.tags ?? [] },
    );

    const err = await expectRefusal(
      putPage.handler(remoteCtx(), { slug, content: truncated, expected_revision: read.revision }),
    );
    expect(err.code).toBe('page_shrink_refused');
    expect(err.message).toContain(String(LOWER_THRESHOLD));
    expect(JSON.parse(err.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });
    expect(await requestCountFor(slug)).toBe(beforeReqs);
    expect((await engine.getPage(slug))!.compiled_truth).toBe(seeded.compiled_truth);
  });

  test('put_page with force: true without expected_revision refuses at admission without queueing', async () => {
    const slug = 'notes/forced-lowered-example';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    const fullContent = makeMarkdownPage('Forced replace log', 20_000, 'v1');
    const seeded = await seedPage(slug, fullContent);
    const beforeReqs = await requestCountFor(slug);

    const err = await expectRefusal(
      putPage.handler(remoteCtx(), { slug, content: fullContent, force: true }),
    );
    expect(err.code).toBe('revision_required');
    expect(err.message).toContain(String(LOWER_THRESHOLD));
    expect(JSON.parse(err.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });
    expect(await requestCountFor(slug)).toBe(beforeReqs);
    expect((await engine.getPage(slug))!.compiled_truth).toBe(seeded.compiled_truth);

    // Even with allow_shrink: true, force: true must not bypass expected_revision.
    const errShrinkForce = await expectRefusal(
      putPage.handler(remoteCtx(), { slug, content: '---\ntype: note\ntitle: Tiny\n---\n\nTiny.\n', force: true, allow_shrink: true }),
    );
    expect(errShrinkForce.code).toBe('revision_required');
    expect(errShrinkForce.message).toContain(String(LOWER_THRESHOLD));
    expect(await requestCountFor(slug)).toBe(beforeReqs);
  });

  test('put_page with mixed-case slug still enforces guard at admission', async () => {
    const slug = 'notes/mixed-case-large-example';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    const fullContent = makeMarkdownPage('Mixed case log', 20_000, 'v1');
    await seedPage(slug, fullContent);
    const beforeReqs = await requestCountFor(slug);

    const err = await expectRefusal(
      putPage.handler(remoteCtx(), { slug: 'Notes/Mixed-Case-Large-Example', content: fullContent, force: true }),
    );
    expect(err.code).toBe('revision_required');
    expect(err.message).toContain(String(LOWER_THRESHOLD));
    expect(await requestCountFor(slug)).toBe(beforeReqs);
  });

  test('put_pages refuses truncated large page at admission while committing healthy sibling pages', async () => {
    const largeSlug = 'notes/batch-large-example';
    const siblingSlug = 'notes/batch-sibling-example';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    const seeded = await seedPage(largeSlug, makeMarkdownPage('Batch large log', 20_000, 'v1'));
    const beforeReqs = await requestCountFor(largeSlug);

    const result = await putPages.handler(remoteCtx(), {
      request_id: randomUUID(),
      pages: [
        { slug: largeSlug, content: '---\ntype: note\ntitle: Truncated\n---\n\nOnly first window.\n', expected_revision: seeded.revision },
        { slug: siblingSlug, content: '---\ntype: note\ntitle: Sibling\n---\n\nHealthy sibling note.\n' },
      ],
    }) as Record<string, any>;

    expect(result.state).toBe('partial');
    expect(result.pages[0]).toMatchObject({ slug: largeSlug, state: 'refused', error: { code: 'page_shrink_refused' } });
    expect(result.pages[0].error.message).toContain(String(LOWER_THRESHOLD));
    expect(JSON.parse(result.pages[0].error.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });
    expect(result.pages[1]).toMatchObject({ slug: siblingSlug, state: 'committed' });
    expect(await requestCountFor(largeSlug)).toBe(beforeReqs);
    expect((await engine.getPage(largeSlug))!.compiled_truth).toBe(seeded.compiled_truth);
    expect((await engine.getPage(siblingSlug))!.compiled_truth).toContain('Healthy sibling note.');
  });

  test('preparation guard catches frontmatter-padded shrink that passes raw-byte admission', async () => {
    const slug = 'notes/frontmatter-padded-example';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    const seeded = await seedPage(slug, makeMarkdownPage('Frontmatter test log', 16_000, 'v1'));

    // Raw markdown exceeds 50% of 16 KB via frontmatter padding, so admission raw-byte
    // check passes, while the parsed body is < 50% and must fail at preparation.
    const padded = serializeMarkdown({ padding: 'p'.repeat(11_000) }, 'Tiny truncated body.', '', { type: 'note', title: 'Padded', tags: [] });
    expect(Buffer.byteLength(padded, 'utf8')).toBeGreaterThan(10_000);

    const err = await expectRefusal(
      putPage.handler(remoteCtx(), { slug, content: padded, expected_revision: seeded.revision }),
    );
    expect(err.code).toBe('page_shrink_refused');
    expect(err.message).toContain(String(LOWER_THRESHOLD));
    expect((await engine.getPage(slug))!.compiled_truth).toBe(seeded.compiled_truth);

    // Direct assertLargePageReplacement check verifies both shrink detail and force: true guard.
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    const directShrink = await expectRefusal(
      assertLargePageReplacement(engine, slug, 'default', { expected_revision: snap.revision }, snap, { compiled_truth: 'Tiny.', timeline: '' }),
    );
    expect(directShrink.code).toBe('page_shrink_refused');
    expect(directShrink.message).toContain(String(LOWER_THRESHOLD));
    expect(JSON.parse(directShrink.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });

    const directForce = await expectRefusal(
      assertLargePageReplacement(engine, slug, 'default', { force: true }, snap, { compiled_truth: snap.page.compiled_truth, timeline: '' }),
    );
    expect(directForce.code).toBe('revision_required');
    expect(directForce.message).toContain(String(LOWER_THRESHOLD));
    expect(JSON.parse(directForce.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });
  });

  test('commit_page_upload enforces lowered threshold and allows retry with allow_shrink: true', async () => {
    const slug = 'notes/upload-lowered-example';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    const seeded = await seedPage(slug, makeMarkdownPage('Upload threshold log', 20_000, 'v1'));

    const smaller = '---\ntype: note\ntitle: Smaller upload\n---\n\nShort replacement.\n';
    const bytes = Buffer.byteLength(smaller, 'utf8');
    const sha256 = createHash('sha256').update(smaller, 'utf8').digest('hex');
    const begun = await beginUpload.handler(remoteCtx(), {
      slug,
      mode: 'replace',
      total_bytes: bytes,
      sha256,
      expected_revision: seeded.revision,
      request_id: randomUUID(),
    }) as Record<string, any>;
    await uploadPart.handler(remoteCtx(), { upload_id: begun.upload_id, part: 0, text: smaller, part_sha256: sha256 });

    const err = await expectRefusal(commitUpload.handler(remoteCtx(), { upload_id: begun.upload_id }));
    expect(err.code).toBe('page_shrink_refused');
    expect(err.message).toContain(String(LOWER_THRESHOLD));
    expect(JSON.parse(err.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });
    expect((await engine.getPage(slug))!.compiled_truth).toBe(seeded.compiled_truth);

    await commitUpload.handler(remoteCtx(), { upload_id: begun.upload_id, allow_shrink: true });
    expect((await engine.getPage(slug))!.compiled_truth.trim()).toBe('Short replacement.');
  });

  test('remote capture cannot silently truncate or force-overwrite an existing large page', async () => {
    const slug = 'notes/capture-large-example';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    const seeded = await seedPage(slug, makeMarkdownPage('Capture guard log', 20_000, 'v1'));
    const beforeReqs = await requestCountFor(slug);

    const errShrink = await expectRefusal(
      captureOp.handler(remoteCtx(), { slug, content: 'Short capture.', expected_revision: seeded.revision }),
    );
    expect(errShrink.code).toBe('page_shrink_refused');
    expect(errShrink.message).toContain(String(LOWER_THRESHOLD));
    expect(await requestCountFor(slug)).toBe(beforeReqs);

    const errForce = await expectRefusal(
      captureOp.handler(remoteCtx(), { slug, content: 'x'.repeat(21_000), force: true }),
    );
    expect(errForce.code).toBe('revision_required');
    expect(errForce.message).toContain(String(LOWER_THRESHOLD));
    expect(await requestCountFor(slug)).toBe(beforeReqs);
    expect((await engine.getPage(slug))!.compiled_truth).toBe(seeded.compiled_truth);
  });

  test('file-plane config.mcp.inline_body_bytes (< 256 KB) is enforced when DB config is unset', async () => {
    const slug = 'notes/file-config-threshold-example';
    const fileConfig = { engine: 'pglite', embedding_disabled: true, mcp: { inline_body_bytes: LOWER_THRESHOLD } } as unknown as GBrainConfig;
    const seeded = await seedPage(slug, makeMarkdownPage('File config log', 20_000, 'v1'));
    await disposePersistenceConsumer(engine);

    const err = await expectRefusal(
      putPage.handler(remoteCtx({ config: fileConfig }), {
        slug,
        content: '---\ntype: note\ntitle: Short\n---\n\nShort body.\n',
        expected_revision: seeded.revision,
      }),
    );
    expect(err.code).toBe('page_shrink_refused');
    expect(err.message).toContain(String(LOWER_THRESHOLD));
    expect(JSON.parse(err.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });

    // Also verify prepare path honors fileConfig when admission passes via frontmatter padding.
    const padded = serializeMarkdown({ padding: 'p'.repeat(12_000) }, 'Short body.', '', { type: 'note', title: 'Padded', tags: [] });
    const prepErr = await expectRefusal(
      putPage.handler(remoteCtx({ config: fileConfig }), { slug, content: padded, expected_revision: seeded.revision }),
    );
    expect(prepErr.code).toBe('page_shrink_refused');
    expect(prepErr.message).toContain(String(LOWER_THRESHOLD));
    expect((await engine.getPage(slug))!.compiled_truth).toBe(seeded.compiled_truth);
  });

  test('legitimate non-truncated replacements, allow_shrink: true, and <= threshold writes succeed', async () => {
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));

    // 1. Legitimate non-truncated replacement (>= 50% of stored body) with expected_revision
    const bigSlug = 'notes/legit-replace-example';
    const v1 = makeMarkdownPage('Legit replace', 20_000, 'v1');
    const seeded = await seedPage(bigSlug, v1);
    const v2 = v1.replace('v1', 'v2-updated');
    await putPage.handler(remoteCtx(), { slug: bigSlug, content: v2, expected_revision: seeded.revision });
    expect((await engine.getPage(bigSlug))!.compiled_truth).toContain('v2-updated');

    // 2. Legitimate non-truncated replacement via put_pages
    const snap2 = (await engine.readPageSnapshot(bigSlug, { sourceId: 'default' }))!;
    const v3 = v2.replace('v2-updated', 'v3-batch');
    const batchOk = await putPages.handler(remoteCtx(), {
      request_id: randomUUID(),
      pages: [{ slug: bigSlug, content: v3, expected_revision: snap2.revision }],
    }) as Record<string, any>;
    expect(batchOk.state).toBe('committed');
    expect((await engine.getPage(bigSlug))!.compiled_truth).toContain('v3-batch');

    // 3. Explicit intentional shrink via put_pages with allow_shrink: true + expected_revision
    const snap3 = (await engine.readPageSnapshot(bigSlug, { sourceId: 'default' }))!;
    const batchShrink = await putPages.handler(remoteCtx(), {
      request_id: randomUUID(),
      pages: [{ slug: bigSlug, content: '---\ntype: note\ntitle: Concise\n---\n\nIntentional summary.\n', expected_revision: snap3.revision, allow_shrink: true }],
    }) as Record<string, any>;
    expect(batchShrink.state).toBe('committed');
    expect((await engine.getPage(bigSlug))!.compiled_truth.trim()).toBe('Intentional summary.');

    // 4. Normal page at exact boundary (<= threshold) allows normal shrink and force: true
    const exactSlug = 'notes/exact-boundary-example';
    const exactBody = 'a'.repeat(LOWER_THRESHOLD);
    const exactSeeded = await seedPage(exactSlug, `---\ntype: note\ntitle: Exact\n---\n\n${exactBody}`);
    expect(Buffer.byteLength(exactSeeded.compiled_truth, 'utf8')).toBe(LOWER_THRESHOLD);
    await putPage.handler(remoteCtx(), { slug: exactSlug, content: '---\ntype: note\ntitle: Exact\n---\n\nSmall now.\n', force: true });
    expect((await engine.getPage(exactSlug))!.compiled_truth.trim()).toBe('Small now.');

    // 5. Trusted local CLI write (remote: false) is unaffected by remote large-page guard
    const localSlug = 'notes/local-exempt-example';
    const localSeeded = await seedPage(localSlug, makeMarkdownPage('Local exempt', 20_000, 'v1'));
    await putPage.handler(localCtx(), { slug: localSlug, content: '---\ntype: note\ntitle: Local\n---\n\nLocal short.\n', expected_revision: localSeeded.revision });
    expect((await engine.getPage(localSlug))!.compiled_truth.trim()).toBe('Local short.');
  });
});

describe('large-page guard safety floor for default, > 256 KB, and invalid/unset mcp.inline_body_bytes', () => {
  test('raising mcp.inline_body_bytes above 256 KB never weakens the 256 KB safety floor', async () => {
    const slug = 'notes/raised-floor-example';
    const raised = DEFAULT_INLINE_BODY_BYTES * 2; // 512 KB
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(raised));
    const overDefault = makeMarkdownPage('Over default 256 KB', DEFAULT_INLINE_BODY_BYTES + 40_000, 'v1');
    const seeded = await seedPage(slug, overDefault);

    // 300 KB page is < 512 KB configured, but > 256 KB floor -> MUST still refuse!
    const shrinkErr = await expectRefusal(
      putPage.handler(remoteCtx(), { slug, content: '---\ntype: note\ntitle: Tiny\n---\n\nTiny.\n', expected_revision: seeded.revision }),
    );
    expect(shrinkErr.code).toBe('page_shrink_refused');
    expect(shrinkErr.message).toContain(String(DEFAULT_INLINE_BODY_BYTES));
    expect(JSON.parse(shrinkErr.detail ?? '{}')).toMatchObject({ inline_body_bytes: DEFAULT_INLINE_BODY_BYTES });

    const forceErr = await expectRefusal(
      putPage.handler(remoteCtx(), { slug, content: overDefault, force: true }),
    );
    expect(forceErr.code).toBe('revision_required');
    expect(forceErr.message).toContain(String(DEFAULT_INLINE_BODY_BYTES));
    expect(JSON.parse(forceErr.detail ?? '{}')).toMatchObject({ inline_body_bytes: DEFAULT_INLINE_BODY_BYTES });

    // A 20 KB page (<= 256 KB) still allows normal replacement
    const smallSlug = 'notes/small-under-raised-example';
    const smallSeeded = await seedPage(smallSlug, makeMarkdownPage('Small under raised', 20_000, 'v1'));
    await putPage.handler(remoteCtx(), { slug: smallSlug, content: '---\ntype: note\ntitle: Small\n---\n\nShort.\n', expected_revision: smallSeeded.revision });
    expect((await engine.getPage(smallSlug))!.compiled_truth.trim()).toBe('Short.');
  }, 60_000);

  test('invalid and unset mcp.inline_body_bytes fall back cleanly to DEFAULT_INLINE_BODY_BYTES', async () => {
    const smallSlug = 'notes/invalid-config-small-example';
    const bigSlug = 'notes/invalid-config-big-example';
    const overDefault = makeMarkdownPage('Over default invalid', DEFAULT_INLINE_BODY_BYTES + 20_000, 'v1');
    const bigSeeded = await seedPage(bigSlug, overDefault);

    for (const bad of ['0', '-500', '0.5', 'not-a-number', 'Infinity', '']) {
      await engine.setConfig(INLINE_BODY_BYTES_KEY, bad);
      const smallSeeded = await seedPage(smallSlug, makeMarkdownPage(`Small ${bad}`, 12_000, 'v1'));
      await putPage.handler(remoteCtx(), { slug: smallSlug, content: '---\ntype: note\ntitle: Small\n---\n\nShort.\n', expected_revision: smallSeeded.revision });
      expect((await engine.getPage(smallSlug))!.compiled_truth.trim()).toBe('Short.');

      const err = await expectRefusal(
        putPage.handler(remoteCtx(), { slug: bigSlug, content: '---\ntype: note\ntitle: Tiny\n---\n\nTiny.\n', expected_revision: bigSeeded.revision }),
      );
      expect(err.code).toBe('page_shrink_refused');
      expect(err.message).toContain(String(DEFAULT_INLINE_BODY_BYTES));
      expect(JSON.parse(err.detail ?? '{}')).toMatchObject({ inline_body_bytes: DEFAULT_INLINE_BODY_BYTES });
    }

    // Invalid DB config falls back to valid file config (< 256 KB)
    await engine.setConfig(INLINE_BODY_BYTES_KEY, 'not-a-number');
    const fileConfig = { engine: 'pglite', embedding_disabled: true, mcp: { inline_body_bytes: 4096 } } as unknown as GBrainConfig;
    const seededSmall = await seedPage(smallSlug, makeMarkdownPage('Fallback to file config', 12_000, 'v1'));
    const fallbackErr = await expectRefusal(
      putPage.handler(remoteCtx({ config: fileConfig }), { slug: smallSlug, content: '---\ntype: note\ntitle: Tiny\n---\n\nTiny.\n', expected_revision: seededSmall.revision }),
    );
    expect(fallbackErr.code).toBe('page_shrink_refused');
    expect(fallbackErr.message).toContain('4096');

    // Invalid non-string/non-number file config (e.g. boolean true) falls back to DEFAULT_INLINE_BODY_BYTES
    await engine.unsetConfig(INLINE_BODY_BYTES_KEY);
    const badFileConfig = { engine: 'pglite', embedding_disabled: true, mcp: { inline_body_bytes: true } } as unknown as GBrainConfig;
    expect(await effectiveLargePageThreshold(engine, badFileConfig)).toBe(DEFAULT_INLINE_BODY_BYTES);
    await putPage.handler(remoteCtx({ config: badFileConfig }), { slug: smallSlug, content: '---\ntype: note\ntitle: Ok\n---\n\nShort ok.\n', expected_revision: seededSmall.revision });
    expect((await engine.getPage(smallSlug))!.compiled_truth.trim()).toBe('Short ok.');

    // DB config takes precedence over file config, while still capping at DEFAULT_INLINE_BODY_BYTES.
    await engine.setConfig(INLINE_BODY_BYTES_KEY, '8192');
    expect(await effectiveLargePageThreshold(engine, fileConfig)).toBe(8192);
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(DEFAULT_INLINE_BODY_BYTES * 4));
    expect(await effectiveLargePageThreshold(engine, fileConfig)).toBe(DEFAULT_INLINE_BODY_BYTES);
  }, 60_000);
});
