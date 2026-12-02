import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operations } from '../src/core/operations.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const home = mkdtempSync(join(tmpdir(), 'gbrain-rederive-search-'));
const env = { GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: home };
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

const ctx = () => ({ engine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false,
  sourceId: 'default', deferEmbeds: true }) as unknown as OperationContext;
const op = (name: string) => operations.find(o => o.name === name)!;

test('search leaves out a page marked needs_rederive', () => withEnv(env, async () => {
  for (const slug of ['wiki/rederive-marked', 'wiki/rederive-plain']) {
    await op('put_page').handler(ctx(), { slug, content: `---\ntitle: ${slug}\ntype: note\n---\n\nzorblax cedar drawers stay open\n` });
  }
  const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'wiki/rederive-marked'`);
  await engine.executeRaw(`INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'test')`, [String(row!.id)]);
  const slugs = (await engine.searchKeyword('zorblax', { limit: 10 })).map(r => r.slug);
  expect(slugs).toContain('wiki/rederive-plain');
  expect(slugs).not.toContain('wiki/rederive-marked');
}));
