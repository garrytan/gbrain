/**
 * The phantom redirect moves a stub's fact rows and links only, so `phantomHasResidue` must keep a stub that holds an
 * attachment, raw data or an identity link. A bare stub is still redirected.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { tryRedirectPhantom } from '../src/core/cycle/phantom-redirect.ts';
import { linkEntityIdentity } from '../src/core/entity-identity.ts';
import { withEnv } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-phantom-attachments-'));
const brainDir = join(root, 'brain');
const store = join(root, 'store');
const env = { GBRAIN_AUDIT_DIR: join(root, 'audit') };
let engine: BrainEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  mkdirSync(join(brainDir, 'people'), { recursive: true });
  mkdirSync(join(root, 'audit'), { recursive: true });
}, 120_000);
afterAll(async () => { await engine.disconnect(); rmSync(root, { recursive: true, force: true }); });

async function seed(stub: string, canonical: string): Promise<void> {
  await engine.putPage(canonical, { title: canonical, type: 'person' as never, compiled_truth: `# ${canonical}\n`, frontmatter: {}, timeline: '' });
  writeFileSync(join(brainDir, `${canonical}.md`), `---\ntype: person\ntitle: ${canonical}\n---\n\n# ${canonical}\n`);
  await engine.putPage(stub, { title: stub, type: 'person' as never, compiled_truth: `# ${stub}\n`, frontmatter: {}, timeline: '' });
  writeFileSync(join(brainDir, `${stub}.md`), `# ${stub}\n`);
}
const redirect = (stub: string) => withEnv(env, async () =>
  tryRedirectPhantom(engine, (await engine.getPage(stub, { sourceId: 'default' }))!, 'default', brainDir, false));
const kept = async (stub: string) => ({ live: !!(await engine.getPage(stub, { sourceId: 'default' })), file: existsSync(join(brainDir, `${stub}.md`)) });

describe('the phantom redirect keeps a stub that holds rows it would not move', () => {
  test('an attachment stored on the stub', async () => {
    await seed('dmitri', 'people/dmitri-example');
    const upload = join(root, 'contract.pdf');
    writeFileSync(upload, 'signed contract');
    const ctx = { engine, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} },
      config: { engine: engine.kind, storage: { backend: 'local', bucket: 'brain-files', localPath: store } } };
    expect(await operationsByName.file_upload!.handler(ctx as never, { path: upload, page_slug: 'dmitri' })).toMatchObject({ status: 'uploaded' });
    expect((await redirect('dmitri')).outcome).toBe('not_phantom');
    expect(await kept('dmitri')).toEqual({ live: true, file: true });
  }, 60_000);

  test('raw data and an identity link stored on the stub', async () => {
    await seed('kofi', 'people/kofi-example');
    await engine.putRawData('kofi', 'enrich:example', { headline: 'Partner' }, { sourceId: 'default' });
    expect((await redirect('kofi')).outcome).toBe('not_phantom');
    expect(await kept('kofi')).toEqual({ live: true, file: true });
    await seed('wanjiru', 'people/wanjiru-example');
    await linkEntityIdentity(engine, { entityId: 'person-wanjiru-example', slug: 'wanjiru', sourceId: 'default' });
    expect((await redirect('wanjiru')).outcome).toBe('not_phantom');
    expect(await kept('wanjiru')).toEqual({ live: true, file: true });
  }, 60_000);

  test('a bare stub is still redirected', async () => {
    await seed('anika', 'people/anika-example');
    expect(await redirect('anika')).toMatchObject({ outcome: 'redirected', canonical: 'people/anika-example' });
    expect(await kept('anika')).toEqual({ live: false, file: false });
  }, 60_000);
});
