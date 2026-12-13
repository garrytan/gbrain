// SCRATCH PROBE (not committed): the lone surrogate through putPage and the segmented shell, per engine.
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { pageMeta } from '../helpers/page-body-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, type ParityBackend, type ParityContext } from './harness.ts';

const { parityTest } = parityArms(testBackends());

async function withReopenStore<T>(backend: ParityBackend, ctx: ParityContext, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const opened = ctx.unconnectedEngine();
  const dir = backend === 'pglite' ? mkdtempSync(join('/var/tmp/', 'p8-sur-probe-')) : null;
  const config = dir ? { ...opened.config, database_path: dir } : opened.config;
  try {
    await opened.engine.connect(config);
    if (backend !== 'postgres') await opened.engine.initSchema();
    return await run(opened.engine);
  } finally {
    await opened.engine.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
const units = (s: string) => [...Array(s.length).keys()].map((i) => s.charCodeAt(i).toString(16).padStart(4, '0')).join(' ');
const err = (e: unknown) => { const x = e as Record<string, unknown> & Error; return { ctor: x?.constructor?.name, code: x?.code ?? null, message: x?.message }; };
async function read(engine: BrainEngine, slug: string) {
  const page = await engine.getPage(slug);
  const slugs = [...(await engine.getAllSlugs())].filter((s) => s === slug);
  if (!page) return { page: null, slugs };
  const v = (page.frontmatter as Record<string, unknown>).v as string;
  const text = JSON.stringify(page.frontmatter);
  return { page: { frontmatterJson: text, vUtf16: units(v), vUtf8Hex: Buffer.from(v, 'utf8').toString('hex'), textUtf8Hex: Buffer.from(text, 'utf8').toString('hex') }, slugs };
}
const INPUT = 'a\ud800b';
for (const path of ['put', 'shell'] as const) {
  parityTest(`surrogate ${path}`, { methods: [path === 'put' ? 'putPage' : 'createSegmentedPageShell', 'getPage', 'getAllSlugs'] }, async (_e, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const slug = `notes/sur-${path}`;
    let error: unknown = null;
    try {
      if (path === 'put') await engine.putPage(slug, { type: 'note', title: 'Sur', compiled_truth: 'sur', timeline: '', frontmatter: { v: INPUT } });
      else await engine.createSegmentedPageShell(slug, { ...pageMeta('Sur shell'), frontmatter: { v: INPUT } }, { sourceId: 'default' });
    } catch (e) { error = e; }
    const before = await read(engine, slug);
    await engine.reconnect();
    const after = await read(engine, slug);
    console.log(`SUR ${path} ${backend} ${JSON.stringify({ inputUtf16: units(INPUT), error: error ? err(error) : null, before, after })}`);
    expect(true).toBe(true);
    return { done: true };
  }));
}
