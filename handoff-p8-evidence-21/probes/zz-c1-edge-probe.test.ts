// SCRATCH PROBE (not committed): how each engine refuses or stores the edge inputs, and whether a refusal writes.
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { pageMeta } from '../helpers/page-body-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, type ParityBackend, type ParityContext } from './harness.ts';

const { parityTest } = parityArms(testBackends());

function describeError(error: unknown) {
  const e = error as Record<string, unknown> & Error;
  return {
    ctor: e?.constructor?.name,
    name: e?.name,
    code: e?.code ?? null,
    message: e?.message,
    ownKeys: e && typeof e === 'object' ? Object.keys(e) : [],
  };
}

async function withReopenStore<T>(backend: ParityBackend, ctx: ParityContext, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const opened = ctx.unconnectedEngine();
  const dir = backend === 'pglite' ? mkdtempSync(join('/var/tmp/', 'p8-c1-probe-')) : null;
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

const EDGES: Record<string, unknown> = {
  NaN: Number.NaN,
  Infinity: Number.POSITIVE_INFINITY,
  '-Infinity': Number.NEGATIVE_INFINITY,
  'undefined array item': [1, undefined, 2],
  'lone surrogate': '\ud800',
};

for (const [label, value] of Object.entries(EDGES)) {
  parityTest(`probe put ${label}`, { methods: ['putPage', 'getPage', 'getAllSlugs'] }, async (engine, backend) => {
    let err: unknown = null;
    try {
      await engine.putPage('notes/probe-edge', { type: 'note', title: 'Edge', compiled_truth: 'edge', timeline: '', frontmatter: { v: value } });
    } catch (e) { err = e; }
    const page = await engine.getPage('notes/probe-edge');
    const slugs = [...(await engine.getAllSlugs())].filter((s) => s.startsWith('notes/probe-edge'));
    const out = {
      error: err ? describeError(err) : null,
      page: page ? { frontmatter: JSON.stringify(page.frontmatter), codes: [...JSON.stringify(page.frontmatter)].map((c) => c.codePointAt(0)!.toString(16)).filter((c) => c.length > 2) } : null,
      slugs,
    };
    console.log(`PROBE put ${label} ${backend} ${JSON.stringify(out)}`);
    expect(true).toBe(true);
    return { done: true };
  });
  parityTest(`probe shell ${label}`, { methods: ['createSegmentedPageShell', 'getPage', 'getAllSlugs'] }, async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const slug = 'notes/probe-edge-shell';
    let err: unknown = null;
    try {
      await engine.createSegmentedPageShell(slug, { ...pageMeta('Edge shell'), frontmatter: { v: value } }, { sourceId: 'default' });
    } catch (e) { err = e; }
    const page = await engine.getPage(slug);
    const slugs = [...(await engine.getAllSlugs())].filter((s) => s.startsWith(slug));
    await engine.reconnect();
    const slugsAfter = [...(await engine.getAllSlugs())].filter((s) => s.startsWith(slug));
    const out = { error: err ? describeError(err) : null, page: page ? JSON.stringify(page.frontmatter) : null, slugs, slugsAfter };
    console.log(`PROBE shell ${label} ${backend} ${JSON.stringify(out)}`);
    expect(true).toBe(true);
    return { done: true };
  }));
}
