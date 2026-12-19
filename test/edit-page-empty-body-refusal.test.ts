/** edit_page that would empty a page body is refused up front (invalid_params), not an owner exception. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test as bunTest } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';

let engine: PGLiteEngine;
let fixture: string;
let registration: LocalRegistration;

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  await disposePersistenceConsumer(engine);
  await resetPgliteState(engine);
  _resetWriteThroughCacheForTest();
  fixture = mkdtempSync(join(tmpdir(), 'gb-edit-empty-'));
  mkdirSync(join(fixture, 'brain'));
  await engine.setConfig('sync.repo_path', join(fixture, 'brain'));
});
afterEach(async () => { await disposePersistenceConsumer(engine); rmSync(fixture, { recursive: true, force: true }); });

async function call(name: string, params: Record<string, unknown>) {
  const response = await withVerifiedLocalRegistration(engine, registration, () => dispatchToolCall(engine, name, params, {
    remote: false, config: { engine: 'pglite' }, sourceId: 'default', logger: { info() {}, warn() {}, error() {} },
  }));
  const text = (response.content[0] as { text: string }).text;
  return { isError: response.isError === true, text };
}

bunTest('an edit that removes the whole body is refused as invalid_params and the page survives', () => withEnv({ GBRAIN_HOME: join(fixture, 'home') }, async () => {
  registration = await registerLocalWriter(engine, 'cli');
  try {
    const body = 'Only body line.\n';
    const put = await call('put_page', { slug: 'notes/empty-me', content: `---\ntitle: Example\ntype: note\n---\n\n${body}`, request_id: randomUUID() });
    expect(put.isError).toBe(false);
    const got = JSON.parse((await call('get_page', { slug: 'notes/empty-me', include_content: true })).text) as { content: string; revision: string; compiled_truth?: string };
    const whole = got.content.slice(got.content.indexOf('Only body line.'));
    const result = await call('edit_page', { slug: 'notes/empty-me', expected_revision: got.revision, edits: [{ old_text: whole.trimEnd(), new_text: '' }], request_id: randomUUID() });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('invalid_params');
    expect(result.text).not.toContain('owner_exception');
    expect(result.text).not.toContain('storage_error');
    const page = await engine.getPage('notes/empty-me', { sourceId: 'default' });
    expect(page?.compiled_truth).toContain('Only body line.');
  } finally { await disposePersistenceConsumer(engine); }
}), 60_000);
