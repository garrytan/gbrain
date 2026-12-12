/**
 * A read that finds no page answers with the id exactly as the caller typed it, in the message and in any printed fix,
 * so an agent that re-runs the fix sends what it sent.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: `get_page` (and every read `withNormalizedSlugParams` wraps) by a missing mixed-case slug throws
 *     `page_not_found` whose message and verified soft-delete fix carry the caller's bytes, not the normal form.
 *     A never-stored slug has no such fix.
 *  2. Regression: full CI on #9944 (serial-tests 4, test/agent-injection-http-view.serial.test.ts): the fix argv came
 *     back lowercased (`.../PWNED` -> `.../pwned`).
 *  3. Existing coverage: that serial test, through the CLI; this one is the cheap operation-level pin.
 *  4. Seam: none. A real PGLite engine and the registry operation.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext, type OperationError } from '../src/core/operations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
afterAll(async () => { await engine.disconnect(); });

async function tombstone(stored: string) {
  await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
    await tx.executeRaw(
      "INSERT INTO pages (source_id, slug, title, type, compiled_truth, deleted_at) VALUES ('default', $1, 'Mixed Case Tombstone', 'note', 'body', now())",
      [stored],
    );
  }, TEST_WRITE_ATTRIBUTION));
}

const context = () => ({ engine, config: { engine: 'pglite' } as never, remote: false, sourceId: 'default', dryRun: false,
  logger: { info() {}, warn() {}, error() {} } } as OperationContext);
const get = (ctx: OperationContext, args: Record<string, unknown>) => operationsByName.get_page!.handler(ctx, args);
const miss = (ctx: OperationContext, slug: string) => get(ctx, { slug }).then(
  () => { throw new Error(`Unexpected successful read for ${slug}`); }, (err: OperationError) => err);

test('get_page by a missing mixed-case slug names that slug as typed, in the message and the fix', async () => {
  const typed = 'a;Touch $(X)/PWNED';
  await tombstone(typed.toLowerCase());
  const ctx = context();
  const caught = await miss(ctx, typed);
  expect({ code: caught.code, message: caught.message, argv: caught.fix?.argv?.at(-1), mcp: caught.fix?.mcp?.arguments?.slug })
    .toEqual({ code: 'page_not_found', message: `Page not found: ${typed}`, argv: typed, mcp: typed });

  expect(caught.fix?.argv).toEqual(['gbrain', 'get', '--include-deleted', '--', typed]);
  expect(caught.fix?.mcp?.arguments).toEqual({ slug: typed, include_deleted: true });
  expect(await get(ctx, caught.fix!.mcp!.arguments))
    .toMatchObject({ slug: typed.toLowerCase(), compiled_truth: 'body' });

  const absent = 'Never;Existed/MIXED';
  const absentErr = await miss(ctx, absent);
  expect({ code: absentErr.code, message: absentErr.message, fix: absentErr.fix })
    .toEqual({ code: 'page_not_found', message: `Page not found: ${absent}`, fix: undefined });
});

test('verified retries follow both lowercase legacy bytes and NFC without bypassing caller restrictions', async () => {
  for (const [typed, stored] of [['Notes/Cafe\u0301', 'notes/café'], ['Notes/Legacy-Cafe\u0301', 'notes/legacy-cafe\u0301']] as const) {
    await tombstone(stored);
    const ctx = context();
    const caught = await miss(ctx, typed);
    expect(caught.fix?.mcp?.arguments).toEqual({ slug: typed, include_deleted: true });
    expect(await get(ctx, caught.fix!.mcp!.arguments)).toMatchObject({ slug: stored, compiled_truth: 'body' });
    const denied = await miss({ ...ctx, remote: true, isCallable: (_, args) => !(args?.slug === typed && args.include_deleted) }, typed);
    expect(denied.code).toBe('page_not_found');
    expect(denied.fix).toBeUndefined();
    expect(denied.suggestion).not.toMatch(/include_deleted|soft-deleted/);
  }
});
