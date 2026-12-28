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
import { OperationError, type AuthInfo } from '../src/core/ops/contract.ts';
import { DEFAULT_INLINE_BODY_BYTES, INLINE_BODY_BYTES_KEY } from '../src/core/ops/get-page-body.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { renderTakesFence } from '../src/core/takes-fence.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { assertLargePageSnapshotAdmission } from '../src/core/persistence/large-page-guard.ts';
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
const LOWER_THRESHOLD = 4096;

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
    expect(JSON.parse(err.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });
    expect((await engine.getPage(slug))!.compiled_truth).toBe(seeded.compiled_truth);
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
    await putPage.handler(remoteCtx({ config: badFileConfig }), { slug: smallSlug, content: '---\ntype: note\ntitle: Ok\n---\n\nShort ok.\n', expected_revision: seededSmall.revision });
    expect((await engine.getPage(smallSlug))!.compiled_truth.trim()).toBe('Short ok.');

    // DB config takes precedence over file config (8192 DB beats 4096 file), while still capping at DEFAULT_INLINE_BODY_BYTES.
    const precedenceSlug = 'notes/precedence-example';
    const seeded6k = await seedPage(precedenceSlug, makeMarkdownPage('Precedence log', 6_000, 'v1'));
    await engine.setConfig(INLINE_BODY_BYTES_KEY, '8192');
    await putPage.handler(remoteCtx({ config: fileConfig }), { slug: precedenceSlug, content: '---\ntype: note\ntitle: Ok\n---\n\nShort ok.\n', expected_revision: seeded6k.revision });
    expect((await engine.getPage(precedenceSlug))!.compiled_truth.trim()).toBe('Short ok.');

    // DB config raised above 256 KB still enforces the 256 KB floor even alongside a lower file config.
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(DEFAULT_INLINE_BODY_BYTES * 4));
    const seededBig2 = await seedPage(bigSlug, makeMarkdownPage('Oversized log 2', DEFAULT_INLINE_BODY_BYTES + 20_000, 'v2'));
    const cappedErr = await expectRefusal(
      putPage.handler(remoteCtx({ config: fileConfig }), { slug: bigSlug, content: '---\ntype: note\ntitle: Tiny\n---\n\nTiny.\n', expected_revision: seededBig2.revision }),
    );
    expect(cappedErr.code).toBe('page_shrink_refused');
    expect(JSON.parse(cappedErr.detail ?? '{}')).toMatchObject({ inline_body_bytes: DEFAULT_INLINE_BODY_BYTES });
  }, 60_000);

  test('remote put_page checks slug-fence, page visibility, and request_id replay before large-page admission (no existence/size oracle)', async () => {
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));

    // 1. Private page probed with mixed-case slug returns page_not_found (never revision_required / stored_bytes).
    const privSlug = 'private/executive-comp-example';
    const privBody = serializeMarkdown({ visibility: 'private' }, '# Private\n\n' + 'Secret compensation note for acme-example. '.repeat(200), '', { type: 'note', title: 'Private', tags: [] });
    await seedPage(privSlug, privBody);
    const privErr = await expectRefusal(
      putPage.handler(remoteCtx(), { slug: 'Private/Executive-Comp-Example', content: 'tiny', force: true, request_id: randomUUID() }),
    );
    expect(privErr.code).toBe('page_not_found');
    expect(privErr.detail ?? '').not.toContain('stored_bytes');

    // 2. Out-of-fence slug returns permission_denied (never revision_required / stored_bytes).
    const fencedSlug = 'projects/roadmap-example';
    await seedPage(fencedSlug, makeMarkdownPage('Roadmap', 12_000, 'v1'));
    const fencedCtx = remoteCtx();
    fencedCtx.auth = { ...fencedCtx.auth!, boundSlugPrefixes: ['wiki/agents/fenced/'] };
    const fencedErr = await expectRefusal(
      putPage.handler(fencedCtx, { slug: fencedSlug, content: 'tiny', force: true, request_id: randomUUID() }),
    );
    expect(fencedErr.code).toBe('permission_denied');
    expect(fencedErr.detail ?? '').not.toContain('stored_bytes');

    // 3. Idempotent request_id replay succeeds even after the page grows past mcp.inline_body_bytes.
    const replaySlug = 'notes/replay-growth-example';
    const reqId = randomUUID();
    const initial = await putPage.handler(remoteCtx(), { slug: replaySlug, content: '---\ntype: note\ntitle: Small\n---\n\nInitial short text.\n', request_id: reqId }) as Record<string, any>;
    expect(initial.status).toBe('created_or_updated');
    await seedPage(replaySlug, makeMarkdownPage('Grown page', 12_000, 'v2'));
    const replayed = await putPage.handler(remoteCtx(), { slug: replaySlug, content: '---\ntype: note\ntitle: Small\n---\n\nInitial short text.\n', request_id: reqId }) as Record<string, any>;
    expect(replayed.status).toBe('created_or_updated');
  });

  test('force: true meeting a concurrently grown large page at preparation terminates immediately (no infinite reprepare loop)', async () => {
    const slug = 'notes/grown-at-prepare-example';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    await seedPage(slug, '---\ntype: note\ntitle: Small\n---\n\nInitial small body.\n');

    let prepCalls = 0;
    let grew = false;
    installFaultHook(async (point, detail) => {
      if (point !== 'consumer:preparing' || detail.operation !== 'put_page') return;
      prepCalls++;
      if (!grew) {
        grew = true;
        await engine.executeRaw(
          'UPDATE pages SET compiled_truth = $1 WHERE slug = $2 AND source_id = $3',
          ['# Grown\n\n' + 'Concurrent growth entry for acme-example. '.repeat(180), slug, 'default'],
        );
      }
    });
    try {
      const err = await expectRefusal(
        putPage.handler(remoteCtx({ writeWaitMs: 3_000 }), { slug, content: '---\ntype: note\ntitle: Forced\n---\n\nForced replacement.\n', force: true, request_id: randomUUID() }),
      );
      expect(err.code).toBe('revision_required');
      expect(JSON.parse(err.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });
      expect(prepCalls).toBe(1);
    } finally {
      installFaultHook(undefined);
    }
  });

  test('transient DB error reading mcp.inline_body_bytes fails closed instead of widening threshold to 256 KB', async () => {
    const slug = 'notes/fail-closed-config-example';
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    const seeded = await seedPage(slug, makeMarkdownPage('Fail closed log', 8_000, 'v1'));

    const protoGetConfig = Object.getPrototypeOf(engine).getConfig as typeof engine.getConfig;
    let injected = 0;
    engine.getConfig = async function (this: PGLiteEngine, key: string) {
      if (key === INLINE_BODY_BYTES_KEY) {
        injected++;
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      }
      return protoGetConfig.call(this, key);
    };

    try {
      let failed = false;
      try {
        await putPage.handler(remoteCtx(), { slug, content: '---\ntype: note\ntitle: Truncated\n---\n\nTiny.\n', expected_revision: seeded.revision, request_id: randomUUID() });
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
      expect(injected).toBeGreaterThanOrEqual(1);
    } finally {
      delete (engine as { getConfig?: unknown }).getConfig;
    }
    expect((await engine.getPage(slug))!.compiled_truth).toBe(seeded.compiled_truth);
  });

  test('hidden takes and private facts neither lock out remote round-trips nor leak raw stored_bytes', async () => {
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));

    // 1. Small visible prose (~200 B) + large hidden takes fence (~7 KB): get_page returns unwindowed body, so remote round-trip must succeed and preserve takes.
    const takesSlug = 'companies/acme-takes-example';
    const takesBlock = renderTakesFence(Array.from({ length: 40 }, (_, i) => ({
      rowNum: i + 1,
      holder: 'people/alice-example',
      kind: 'opinion',
      weight: 0.8,
      sinceDate: '2026-06-15',
      claim: 'Private take number ' + (i + 1) + ' with substantial commentary about acme-example strategy and roadmap milestones.',
      active: true,
    })));
    const takesPage = serializeMarkdown({}, '# Acme Example\n\nShort visible summary for acme-example.\n\n' + takesBlock, '', { type: 'company', title: 'Acme Example', tags: [] });
    const seededTakes = await seedPage(takesSlug, takesPage);
    expect(Buffer.byteLength(seededTakes.compiled_truth, 'utf8')).toBeGreaterThan(LOWER_THRESHOLD);

    const readTakes = await getPage.handler(remoteCtx(), { slug: takesSlug, include_content: true }) as Record<string, any>;
    expect(readTakes.content).toBeDefined();
    expect(readTakes.content).not.toContain('Private take number 1');

    const editedContent = (readTakes.content as string).replace('Short visible summary', 'Updated visible summary');
    const putOk = await putPage.handler(remoteCtx(), { slug: takesSlug, content: editedContent, expected_revision: readTakes.revision, request_id: randomUUID() }) as Record<string, any>;
    expect(putOk.status).toBe('created_or_updated');
    const afterTakes = (await engine.getPage(takesSlug))!;
    expect(afterTakes.compiled_truth).toContain('Updated visible summary');
    expect(afterTakes.compiled_truth).toContain('Private take number 40');

    // Same round-trip through remote capture succeeds too.
    const readTakes2 = await getPage.handler(remoteCtx(), { slug: takesSlug, include_content: true }) as Record<string, any>;
    const capOk = await captureOp.handler(remoteCtx(), { slug: takesSlug, content: (readTakes2.content as string).replace('Updated visible summary', 'Captured visible summary'), expected_revision: readTakes2.revision, request_id: randomUUID() }) as Record<string, any>;
    expect(capOk.status).toBe('created_or_updated');
    expect((await engine.getPage(takesSlug))!.compiled_truth).toContain('Private take number 40');

    // 2. Small visible prose + large private facts fence: remote round-trip succeeds and preserves private facts.
    const factsSlug = 'people/alice-facts-example';
    const factsBlock = renderFactsTable([
      { rowNum: 1, claim: 'Role is Engineer at acme-example', kind: 'fact', confidence: 0.95, visibility: 'world', notability: 'high', validFrom: '2026-06-01', source: 'manual', active: true },
      ...Array.from({ length: 40 }, (_, i) => ({
        rowNum: i + 2,
        claim: 'Confidential fact ' + (i + 1) + ' with long private details that must never leak to remote readers or lock them out.',
        kind: 'fact' as const,
        confidence: 0.9,
        visibility: 'private' as const,
        notability: 'high' as const,
        validFrom: '2026-06-01',
        source: 'manual',
        active: true,
      })),
    ]);
    const factsPage = serializeMarkdown({}, '# Alice Example\n\nPublic bio for alice-example.\n\n' + factsBlock, '', { type: 'person', title: 'Alice Example', tags: [] });
    const seededFacts = await seedPage(factsSlug, factsPage);
    expect(Buffer.byteLength(seededFacts.compiled_truth, 'utf8')).toBeGreaterThan(LOWER_THRESHOLD);

    const readFacts = await getPage.handler(remoteCtx(), { slug: factsSlug, include_content: true }) as Record<string, any>;
    expect(readFacts.content).toBeDefined();
    expect(readFacts.content).not.toContain('Confidential fact 1');
    const batchOk = await putPages.handler(remoteCtx(), {
      request_id: randomUUID(),
      pages: [{ slug: factsSlug, content: (readFacts.content as string).replace('Public bio', 'Refined public bio'), expected_revision: readFacts.revision }],
    }) as { pages: Array<{ state: string }> };
    expect(batchOk.pages[0]!.state).toBe('committed');
    expect((await engine.getPage(factsSlug))!.compiled_truth).toContain('Confidential fact 40');

    // 3. Large visible prose (~5 KB) + large hidden takes (~6 KB, raw ~11 KB): stored_bytes reports ONLY visible size (~5 KB), never ~11 KB.
    const mixedSlug = 'companies/mixed-large-example';
    const visibleProse = '# Mixed Large\n\n' + 'Visible roadmap paragraph for acme-example. '.repeat(130);
    const mixedPage = serializeMarkdown({}, visibleProse + '\n\n' + takesBlock, '', { type: 'company', title: 'Mixed Large', tags: [] });
    const seededMixed = await seedPage(mixedSlug, mixedPage);
    const rawBytes = Buffer.byteLength(seededMixed.compiled_truth, 'utf8');
    const visBytes = Buffer.byteLength(visibleProse, 'utf8');
    expect(visBytes).toBeGreaterThan(LOWER_THRESHOLD);
    expect(rawBytes).toBeGreaterThan(visBytes + 4000);

    const forceErr = await expectRefusal(
      putPage.handler(remoteCtx(), { slug: mixedSlug, content: 'tiny', force: true, request_id: randomUUID() }),
    );
    expect(forceErr.code).toBe('revision_required');
    const forceDetail = JSON.parse(forceErr.detail ?? '{}') as { stored_bytes: number };
    expect(forceDetail.stored_bytes).toBeLessThan(visBytes + 200);
    expect(forceDetail.stored_bytes).toBeLessThan(rawBytes - 3000);

    const shrinkErr = await expectRefusal(
      putPage.handler(remoteCtx(), { slug: mixedSlug, content: '---\ntype: company\ntitle: Tiny\n---\n\nTiny.\n', expected_revision: seededMixed.revision, request_id: randomUUID() }),
    );
    expect(shrinkErr.code).toBe('page_shrink_refused');
    const shrinkDetail = JSON.parse(shrinkErr.detail ?? '{}') as { stored_bytes: number };
    expect(shrinkDetail.stored_bytes).toBe(forceDetail.stored_bytes);
  });

  test('narrowed owner callers (stdio, room, on_behalf_of) round-trip hidden fences and slug-fenced HTTP owners keep takes parity', async () => {
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const ownerId = 'alice-owner-' + randomUUID().slice(0, 6);
    await addMember(engine, ownerId, { name: 'Alice Owner' });
    await setOwner(engine, ownerId);
    __resetPrivateVisibilityCacheForTests();

    const ownerClient = await provider.registerClientManual('owner-client-' + randomUUID().slice(0, 6), ['client_credentials'], 'read write', [], 'default');
    await bindCredential(engine, { kind: 'client', id: ownerClient.clientId }, { member: ownerId });
    await engine.executeRaw("UPDATE oauth_clients SET may_act_for = $1::text[] WHERE client_id = $2", [['member:' + ownerId], ownerClient.clientId]);
    const ownerToken = (await provider.exchangeClientCredentials(ownerClient.clientId, ownerClient.clientSecret ?? '')).access_token;
    const ownerAuth = await provider.verifyAccessToken(ownerToken) as unknown as AuthInfo;

    const fencedClient = await provider.registerClientManual('owner-fenced-' + randomUUID().slice(0, 6), ['client_credentials'], 'read write', [], 'default');
    await engine.executeRaw("UPDATE oauth_clients SET bound_slug_prefixes = $1::text[] WHERE client_id = $2", [['companies/'], fencedClient.clientId]);
    await bindCredential(engine, { kind: 'client', id: fencedClient.clientId }, { member: ownerId });
    const fencedToken = (await provider.exchangeClientCredentials(fencedClient.clientId, fencedClient.clientSecret ?? '')).access_token;
    const fencedAuth = await provider.verifyAccessToken(fencedToken) as unknown as AuthInfo;

    const takesBlock = renderTakesFence(Array.from({ length: 45 }, (_, i) => ({
      rowNum: i + 1,
      holder: 'people/alice-example',
      kind: 'opinion',
      weight: 0.8,
      sinceDate: '2026-06-15',
      claim: 'Owner take ' + (i + 1) + ' containing detailed analysis of acme-example quarterly metrics and projections.',
      active: true,
    })));
    const factsBlock = renderFactsTable([
      { rowNum: 1, claim: 'Public status active', kind: 'fact', confidence: 0.95, visibility: 'world', notability: 'high', validFrom: '2026-06-01', source: 'manual', active: true },
      ...Array.from({ length: 40 }, (_, i) => ({
        rowNum: i + 2,
        claim: 'Owner private note ' + (i + 1) + ' with sensitive detail hidden in narrowed owner contexts.',
        kind: 'fact' as const,
        confidence: 0.9,
        visibility: 'private' as const,
        notability: 'high' as const,
        validFrom: '2026-06-01',
        source: 'manual',
        active: true,
      })),
    ]);
    const slug = 'companies/owner-narrowed-example';
    const fullPage = serializeMarkdown({}, '# Acme Narrowed\n\nShort visible intro.\n\n' + factsBlock + '\n\n' + takesBlock, '', { type: 'company', title: 'Acme Narrowed', tags: [] });
    await seedPage(slug, fullPage);

    // (a) stdio owner (--stdio-member): get_page strips private facts & takes; round-trip put_page & capture succeed.
    const stdioRead = await dispatchToolCall(engine, 'get_page', { slug, include_content: true }, { remote: true, transport: 'stdio', stdioMember: ownerId, sourceId: 'default' });
    expect(stdioRead.isError).not.toBe(true);
    const stdioObj = JSON.parse(stdioRead.content[0]!.text) as { content: string; revision: string };
    expect(stdioObj.content).not.toContain('Owner take 1');
    expect(stdioObj.content).not.toContain('Owner private note 1');

    const stdioPut = await dispatchToolCall(engine, 'put_page', {
      slug, content: stdioObj.content.replace('Short visible intro.', 'Stdio edited intro.'), expected_revision: stdioObj.revision, request_id: randomUUID(),
    }, { remote: true, transport: 'stdio', stdioMember: ownerId, sourceId: 'default' });
    expect(stdioPut.isError).not.toBe(true);

    const stdioRead2 = await dispatchToolCall(engine, 'get_page', { slug, include_content: true }, { remote: true, transport: 'stdio', stdioMember: ownerId, sourceId: 'default' });
    const stdioObj2 = JSON.parse(stdioRead2.content[0]!.text) as { content: string; revision: string };
    const stdioCap = await dispatchToolCall(engine, 'capture', {
      slug, content: stdioObj2.content.replace('Stdio edited intro.', 'Stdio captured intro.'), expected_revision: stdioObj2.revision, request_id: randomUUID(),
    }, { remote: true, transport: 'stdio', stdioMember: ownerId, sourceId: 'default' });
    expect(stdioCap.isError).not.toBe(true);

    // (b) HTTP owner inside a declared room: get_page strips private facts & takes; round-trip put_page succeeds without leaking stored_bytes.
    const roomRead = await dispatchToolCall(engine, 'get_page', { slug, include_content: true }, {
      remote: true, transport: 'http', auth: ownerAuth, sourceId: 'default', room: { header: 'member:' + ownerId },
    });
    expect(roomRead.isError).not.toBe(true);
    const roomObj = JSON.parse(roomRead.content[0]!.text) as { content: string; revision: string };
    expect(roomObj.content).not.toContain('Owner take 1');
    const roomPut = await dispatchToolCall(engine, 'put_page', {
      slug, content: roomObj.content.replace('Stdio captured intro.', 'Room edited intro.'), expected_revision: roomObj.revision, request_id: randomUUID(),
    }, { remote: true, transport: 'http', auth: ownerAuth, sourceId: 'default', room: { header: 'member:' + ownerId } });
    expect(roomPut.isError).not.toBe(true);

    // (c) HTTP owner with single-member on_behalf_of: member:<owner>: get_page strips private/takes; round-trip put_page succeeds.
    const oboRead = await dispatchToolCall(engine, 'get_page', { slug, include_content: true }, {
      remote: true, transport: 'http', auth: ownerAuth, sourceId: 'default', onBehalfOf: { header: 'member:' + ownerId },
    });
    expect(oboRead.isError).not.toBe(true);
    const oboObj = JSON.parse(oboRead.content[0]!.text) as { content: string; revision: string };
    expect(oboObj.content).not.toContain('Owner take 1');
    const oboPut = await dispatchToolCall(engine, 'put_page', {
      slug, content: oboObj.content.replace('Room edited intro.', 'OBO edited intro.'), expected_revision: oboObj.revision, request_id: randomUUID(),
    }, { remote: true, transport: 'http', auth: ownerAuth, sourceId: 'default', onBehalfOf: { header: 'member:' + ownerId } });
    expect(oboPut.isError).not.toBe(true);

    // Hidden fences survived all 4 narrowed-owner round-trips intact.
    const afterAll = (await engine.getPage(slug))!;
    expect(afterAll.compiled_truth).toContain('Owner take 45');
    expect(afterAll.compiled_truth).toContain('Owner private note 40');

    // (d) Slug-fenced HTTP owner (boundSlugPrefixes) sees takes in get_page (ownerWidened=true), so a frontmatter-padded truncated write MUST refuse page_shrink_refused at preparation.
    const fencedSlug = 'companies/owner-fenced-takes-example';
    const takesOnlyPage = serializeMarkdown({}, '# Fenced Takes\n\nIntro prose.\n\n' + takesBlock, '', { type: 'company', title: 'Fenced Takes', tags: [] });
    const seededFenced = await seedPage(fencedSlug, takesOnlyPage);
    const fencedRead = await dispatchToolCall(engine, 'get_page', { slug: fencedSlug, body: 'full', include_content: true }, {
      remote: true, transport: 'http', auth: fencedAuth, sourceId: 'default',
    });
    expect(fencedRead.isError).not.toBe(true);
    expect(fencedRead.content[0]!.text).toContain('Owner take 1');
    const paddedTruncated = '---\ntype: company\ntitle: Fenced Takes\npad: "' + 'x'.repeat(5_500) + '"\n---\n\n# Fenced Takes\n\nTruncated.\n';
    const fencedShrink = await dispatchToolCall(engine, 'put_page', {
      slug: fencedSlug, content: paddedTruncated, expected_revision: seededFenced.revision, request_id: randomUUID(),
    }, { remote: true, transport: 'http', auth: fencedAuth, sourceId: 'default' });
    expect(fencedShrink.isError).toBe(true);
    expect(fencedShrink.content[0]!.text).toContain('page_shrink_refused');
  });

  test('commit_page_upload after access revocation fails closed with page_not_found without leaking stored_bytes or revision_changed', async () => {
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const memberId = 'bob-revoked-' + randomUUID().slice(0, 6);
    await addMember(engine, memberId, { name: 'Bob Revoked' });
    __resetPrivateVisibilityCacheForTests();

    const bobClient = await provider.registerClientManual('bob-upload-' + randomUUID().slice(0, 6), ['client_credentials'], 'read write', [], 'default');
    await engine.executeRaw("UPDATE oauth_clients SET surface = 'full' WHERE client_id = $1", [bobClient.clientId]);
    await bindCredential(engine, { kind: 'client', id: bobClient.clientId }, { member: memberId });
    const bobToken = (await provider.exchangeClientCredentials(bobClient.clientId, bobClient.clientSecret ?? '')).access_token;
    const bobAuth = await provider.verifyAccessToken(bobToken) as unknown as AuthInfo;

    const slug = 'notes/revoked-upload-example';
    const seeded = await seedPage(slug, makeMarkdownPage('Revoked upload page', 10_000, 'v1'));
    const tinyBody = '---\ntype: note\ntitle: Tiny\n---\n\nTiny.\n';
    const tinyBuf = Buffer.from(tinyBody, 'utf8');
    const tinySha = createHash('sha256').update(tinyBuf).digest('hex');

    const began = await dispatchToolCall(engine, 'begin_page_upload', {
      slug, mode: 'replace', expected_revision: seeded.revision, total_bytes: tinyBuf.byteLength, sha256: tinySha, request_id: randomUUID(),
    }, { remote: true, transport: 'http', auth: bobAuth, sourceId: 'default', surface: 'full' });
    expect(began.isError).not.toBe(true);
    const uploadId = (JSON.parse(began.content[0]!.text) as { upload_id: string }).upload_id;
    const partRes = await dispatchToolCall(engine, 'upload_page_part', {
      upload_id: uploadId, part: 0, text: tinyBody, part_sha256: tinySha,
    }, { remote: true, transport: 'http', auth: bobAuth, sourceId: 'default', surface: 'full' });
    expect(partRes.isError).not.toBe(true);

    // Revoke Bob's access to unlabelled pages without changing the page's revision.
    await engine.executeRaw('UPDATE access_members SET labelled_only = true WHERE id = $1', [memberId]);
    __resetPrivateVisibilityCacheForTests();

    const commitRes = await dispatchToolCall(engine, 'commit_page_upload', {
      upload_id: uploadId,
    }, { remote: true, transport: 'http', auth: bobAuth, sourceId: 'default', surface: 'full' });
    expect(commitRes.isError).toBe(true);
    expect(commitRes.content[0]!.text).toContain('page_not_found');
    expect(commitRes.content[0]!.text).not.toContain('page_shrink_refused');
    expect(commitRes.content[0]!.text).not.toContain('stored_bytes');
    expect(commitRes.content[0]!.text).not.toContain('revision_changed');

    // Also prove submissionAuthority runs before current?.revision !== row.base_revision: mutate the page revision after revocation and commit again -> still page_not_found, never revision_changed.
    await seedPage(slug, makeMarkdownPage('Revoked upload page', 10_000, 'v2'));
    const commitAfterMove = await dispatchToolCall(engine, 'commit_page_upload', {
      upload_id: uploadId,
    }, { remote: true, transport: 'http', auth: bobAuth, sourceId: 'default', surface: 'full' });
    expect(commitAfterMove.isError).toBe(true);
    expect(commitAfterMove.content[0]!.text).toContain('page_not_found');
    expect(commitAfterMove.content[0]!.text).not.toContain('revision_changed');
  });

  test('segmented storage enforces lowered threshold, preserves hidden-fence round-trips, and converts concurrent generation drift to revision_conflict', async () => {
    await engine.setConfig('pages.segmented_storage', 'on');
    await engine.setConfig(INLINE_BODY_BYTES_KEY, String(LOWER_THRESHOLD));
    try {
      const seedAny = async (slug: string, content: string): Promise<{ revision: string }> => {
        await putPage.handler(localCtx({ writeWaitMs: 30_000 }), { slug, content, force: true, request_id: randomUUID() });
        const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
        return { revision: snap.revision };
      };
      // 1. Segmented page with ~1.06 MiB visible prose: admission and preparation refuse force/shrink at lowered threshold.
      const largeSegSlug = 'notes/segmented-visible-large-example';
      const largeSegBody = makeMarkdownPage('Segmented Large', 1_100_000, 'seg-v1');
      const seededSeg = await seedAny(largeSegSlug, largeSegBody);
      const rawRow = await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug = $1', [largeSegSlug]);
      expect(rawRow[0]?.body_storage).toBe('segmented');

      const forceErr = await expectRefusal(
        putPage.handler(remoteCtx(), { slug: largeSegSlug, content: 'tiny', force: true, request_id: randomUUID() }),
      );
      expect(forceErr.code).toBe('revision_required');
      expect(JSON.parse(forceErr.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });

      const shrinkErr = await expectRefusal(
        putPage.handler(remoteCtx(), { slug: largeSegSlug, content: '---\ntype: note\ntitle: Tiny\n---\n\nTiny.\n', expected_revision: seededSeg.revision, request_id: randomUUID() }),
      );
      expect(shrinkErr.code).toBe('page_shrink_refused');
      expect(JSON.parse(shrinkErr.detail ?? '{}')).toMatchObject({ inline_body_bytes: LOWER_THRESHOLD });

      // 2. Concurrent generation drift (stale snapshot after demotion + manifest sweep) -> structured revision_conflict, never page_body_rows_unreadable or unstructured Error.
      const staleSnap = await engine.readPageSnapshot(largeSegSlug, { sourceId: 'default' });
      expect(staleSnap?.page.body_storage).toBe('segmented');
      await seedAny(largeSegSlug, makeMarkdownPage('Demoted Inline', 2_000, 'demoted'));
      await engine.executeRaw('DELETE FROM page_body_manifest WHERE page_id = $1', [staleSnap!.page.id]);
      const driftErr = await expectRefusal(
        assertLargePageSnapshotAdmission(remoteCtx(), largeSegSlug, 'default', { content: 'tiny', expected_revision: staleSnap!.revision }, staleSnap, 'put_page'),
      );
      expect(driftErr.code).toBe('revision_conflict');

      // 3. Segmented page with tiny visible prose + >1 MiB hidden takes: non-owner remote round-trip succeeds without page_shrink_refused.
      const hiddenSegSlug = 'companies/segmented-hidden-takes-example';
      const padClaim = 'Segmented private commentary for acme-example roadmap milestones. '.repeat(14);
      const segTakes = renderTakesFence(Array.from({ length: 1_200 }, (_, i) => ({
        rowNum: i + 1,
        holder: 'people/alice-example',
        kind: 'opinion',
        weight: 0.8,
        sinceDate: '2026-06-15',
        claim: 'Row ' + (i + 1) + ' ' + padClaim,
        active: true,
      })));
      const hiddenSegPage = serializeMarkdown({}, '# Segmented Hidden\n\nTiny visible summary.\n\n' + segTakes, '', { type: 'company', title: 'Segmented Hidden', tags: [] });
      const seededHiddenSeg = await seedAny(hiddenSegSlug, hiddenSegPage);
      const hiddenStorage = await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug = $1', [hiddenSegSlug]);
      expect(hiddenStorage[0]?.body_storage).toBe('segmented');

      const editedVisible = '---\ntype: company\ntitle: Segmented Hidden\n---\n\n# Segmented Hidden\n\nUpdated visible summary.\n';
      const segPutOk = await putPage.handler(remoteCtx(), {
        slug: hiddenSegSlug, content: editedVisible, expected_revision: seededHiddenSeg.revision, request_id: randomUUID(),
      }) as Record<string, any>;
      expect(segPutOk.status).toBe('created_or_updated');
    } finally {
      await engine.setConfig('pages.segmented_storage', 'off');
    }
  }, 120_000);
});
