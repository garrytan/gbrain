/**
 * Contract: putPage refuses to replace a live, non-empty page with a blank body unless allowEmptyOverwrite is passed.
 * "Blank" is JavaScript's String.prototype.trim() rule (isBlankBody, src/core/utils.ts), which the SQL engines apply
 * (src/core/engine-sql/pages.ts). Every arm must keep or refuse exactly as PGLite and Postgres do, for bodies made of
 * characters the JavaScript and Rust whitespace rules disagree on: U+FEFF (JavaScript whitespace, not Unicode
 * White_Space) and U+0085 (Unicode White_Space, not JavaScript whitespace).
 *
 * Red test only: the fix waits for a ruling.
 */
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, type ParityBackend, type ParityContext } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ORIGINAL = 'Real content that a blank write must not replace.';

for (const [label, body] of [
  ['a byte order mark', '\uFEFF'],
  ['a next-line control', '\u0085'],
  ['a byte order mark, a next-line control and a space', '\uFEFF\u0085 '],
  ['the empty string (control)', ''],
  ['one space (control)', ' '],
] as const) {
  parityTest(`putPage over a non-empty page with ${label} keeps or refuses as SQL does`, {
    methods: ['putPage', 'getPage'],
  }, async engine => {
    await engine.putPage('notes/guarded', { type: 'note', title: 'Guarded', compiled_truth: ORIGINAL });
    const outcome = await engine.putPage('notes/guarded', { type: 'note', title: 'Guarded', compiled_truth: body }).then(
      () => 'written',
      (error: Error) => (/refusing to overwrite non-empty page/.test(error.message) ? 'refused' : `error: ${error.message}`),
    );
    const page = await engine.getPage('notes/guarded');
    // Only whether the original body survived: PGLite returns a stored leading U+FEFF without it while Postgres
    // keeps it, a separate storage difference this guard case does not judge.
    const stored = page?.compiled_truth === ORIGINAL ? 'original' : 'replaced';
    // isBlankBody's rule: refused exactly when JavaScript's trim() leaves nothing, and then the page keeps its body.
    const blank = body.trim() === '';
    expect(outcome).toBe(blank ? 'refused' : 'written');
    if (blank) expect(stored).toBe('original');
    else expect(stored).toBe('replaced');
    return { outcome, stored };
  });
}

/** A second engine of the arm on its own store; PGLite is file-backed, since reconnect on an in-memory brain keeps nothing. */
async function withReopenStore<T>(backend: ParityBackend, ctx: ParityContext, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const opened = ctx.unconnectedEngine();
  const dir = backend === 'pglite' ? mkdtempSync(join(tmpdir(), 'guard-reopen-')) : null;
  const config = dir ? { ...opened.config, database_path: dir } : opened.config;
  try {
    await opened.engine.connect(config);
    // Postgres shares the already initialized arm schema.
    if (backend !== 'postgres') await opened.engine.initSchema();
    return await run(opened.engine);
  } finally {
    await opened.engine.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** The page's body, revision and version history, as this arm stores them. */
async function pageState(engine: BrainEngine, slug: string) {
  const page = await engine.getPage(slug);
  const versions = await engine.getVersions(slug);
  return {
    body: page?.compiled_truth ?? null,
    revision: { content_hash: page?.content_hash ?? null, knowledge_revision: page?.knowledge_revision ?? null, updated_at: page?.updated_at?.toISOString() ?? null },
    history: versions.map(v => ({ id: v.id, compiled_truth: v.compiled_truth ?? null, content_hash: v.content_hash ?? null, knowledge_revision: v.knowledge_revision ?? null })),
  };
}

// After a store reopen: a refused write leaves the body, the revision and the version history exactly as they were,
// and a written body is stored as sent, not trimmed. No body here is written with a leading U+FEFF, so PGLite's
// separate leading byte-order-mark difference is not part of these cases.
for (const [label, body] of [
  ['a byte order mark', '\uFEFF'],
  ['a byte order mark and a space', '\uFEFF '],
  ['a no-break space, an ideographic space and a byte order mark', '\u00A0\u3000\uFEFF'],
  ['a next-line control', '\u0085'],
  ['text then a next-line control', 'Text\u0085'],
  ['the empty string (control)', ''],
] as const) {
  parityTest(`putPage over a non-empty page with ${label} keeps or refuses as SQL does, and the page reads the same after a reopen`, {
    methods: ['putPage', 'getPage', 'createVersion', 'getVersions', 'reconnect'], timeout: 60_000,
  }, async (_arm, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
    const slug = 'notes/guarded';
    await engine.putPage(slug, { type: 'note', title: 'Guarded', compiled_truth: 'First body, kept in the version history.' });
    await engine.createVersion(slug);
    await engine.putPage(slug, { type: 'note', title: 'Guarded', compiled_truth: ORIGINAL });
    await engine.reconnect();
    const before = await pageState(engine, slug);
    const outcome = await engine.putPage(slug, { type: 'note', title: 'Guarded', compiled_truth: body }).then(
      () => 'written',
      (error: Error) => (/refusing to overwrite non-empty page/.test(error.message) ? 'refused' : `error: ${error.message}`),
    );
    await engine.reconnect();
    const after = await pageState(engine, slug);
    const blank = body.trim() === '';
    expect(before.body).toBe(ORIGINAL);
    expect(before.history.length).toBeGreaterThan(0);
    expect(outcome).toBe(blank ? 'refused' : 'written');
    if (blank) expect(after).toEqual(before);
    else expect(after.body).toBe(body);
    return {
      outcome,
      bodyKept: after.body === before.body,
      bodyAsSent: after.body === body,
      revisionKept: JSON.stringify(after.revision) === JSON.stringify(before.revision),
      historyKept: JSON.stringify(after.history) === JSON.stringify(before.history),
    };
  }));
}
