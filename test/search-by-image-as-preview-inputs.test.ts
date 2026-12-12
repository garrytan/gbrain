/**
 * `search_by_image` refuses a host file path, a non-http(s) image URL and an image over the remote byte cap for a
 * remote reader (image.ts), but decided on the caller's `remote` flag, which a local `gbrain search-by-image --as
 * <member>` preview runs with false. The preview therefore read a host file, a file:// URL and a bigger image the member's own
 * key is refused, and its missing-input hint named the CLI flags the member cannot use. Under --as the preview now
 * gets the member's refusals and hint (same error code, message and fix). Controls: the remote member already gets them,
 * and the trusted local caller still reads a host path, a file URL and the local byte cap.
 *
 * Keyless: the image embedding is a fake provider response through a stubbed fetch with placeholder keys (no network).
 * PGLite only, as search-by-image-as-preview.test.ts is (the surface needs the image vector column).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { operationsByName } from '../src/core/operations.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { addMember } from '../src/core/access/members.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';

const FIXTURE_OWNER = 'owner-example';
const MEMBER = 'bob-example';
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
  31, 21, 196, 137, 0, 0, 0, 12, 73, 68, 65, 84, 8, 87, 99, 248, 207, 192, 0, 0, 0, 3, 0, 1,
  90, 12, 105, 240, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);
const origFetch = globalThis.fetch;
let engine: PGLiteEngine;
let dir: string;
let pngPath: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  dir = mkdtempSync(join(tmpdir(), 'gbrain-image-as-inputs-'));
  pngPath = join(dir, 'host-photo.png');
  writeFileSync(pngPath, PNG_BYTES);
});
afterAll(async () => { await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); });

beforeEach(async () => {
  await resetPgliteState(engine);
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ data: [{ embedding: Array.from({ length: 1024 }, () => 0.1), index: 0 }], model: 'voyage-multimodal-3' }), { status: 200 })) as unknown as typeof fetch;
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536,
    embedding_multimodal_model: 'voyage:voyage-multimodal-3', env: { OPENAI_API_KEY: 'test', VOYAGE_API_KEY: 'test' } });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, MEMBER);
});
afterEach(() => { globalThis.fetch = origFetch; resetGateway(); });

type Seen = { ok: true } | { ok: false; code: unknown; message: unknown; suggestion: unknown; fix: unknown };
const run = async (ctx: Record<string, unknown>, params: Record<string, unknown>): Promise<Seen> => {
  try {
    await operationsByName.search_by_image!.handler({ engine, ...ctx } as never, { ...params });
    return { ok: true };
  } catch (e) {
    const err = e as { code?: unknown; message?: unknown; suggestion?: unknown; fix?: unknown };
    return { ok: false, code: err.code, message: err.message, suggestion: err.suggestion, fix: err.fix };
  }
};
const asRun = async (params: Record<string, unknown>): Promise<Seen> => {
  const preview = await openAsPreview(engine, MEMBER, 'search_by_image', true);
  return preview.run(() => run(preview.context({ remote: false, sourceId: 'default' }) as Record<string, unknown>, params));
};
const remoteRun = (params: Record<string, unknown>) => run({ remote: true, auth: { token: 't', clientId: 'image-as-reader', scopes: ['read'] } }, params);
const localRun = (params: Record<string, unknown>) => run({ remote: false }, params);

describe('search_by_image inputs: a --as preview is refused what the member\'s key is refused', () => {
  test('image_path: a host file path is refused to the preview and the member, read for the trusted local caller', async () => {
    const params = { image_path: pngPath };
    const remote = await remoteRun(params);
    expect(remote).toMatchObject({ ok: false, code: 'permission_denied' });
    expect(await asRun(params)).toEqual(remote);
    expect(await localRun(params)).toEqual({ ok: true });
  });

  test('image_url: a file:// URL is refused to the preview and the member, read for the trusted local caller', async () => {
    const params = { image_url: `file://${pngPath}` };
    const remote = await remoteRun(params);
    expect(remote).toMatchObject({ ok: false, code: 'permission_denied' });
    expect(await asRun(params)).toEqual(remote);
    expect(await localRun(params)).toEqual({ ok: true });
  });

  test('image_data over the remote byte cap: the preview gets the member\'s cap, the local caller keeps its own', async () => {
    await engine.setConfig('search.image_query.remote_max_bytes', '16');
    const params = { image_data: PNG_BYTES.toString('base64') };
    const remote = await remoteRun(params);
    expect(remote).toMatchObject({ ok: false });
    expect(await asRun(params)).toEqual(remote);
    expect(await localRun(params)).toEqual({ ok: true });
  });

  test('missing input: the hint names the inputs the member can pass, as for the member\'s key', async () => {
    const remote = await remoteRun({});
    expect(remote).toMatchObject({ ok: false, code: 'invalid_params' });
    expect((remote as { suggestion: string }).suggestion).not.toContain('image-path');
    expect(await asRun({})).toEqual(remote);
    const local = await localRun({});
    expect((local as { suggestion: string }).suggestion).toContain('--image-path');
  });
});
