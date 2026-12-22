/**
 * What the approval of a queued embedding job says about its cap (#13350).
 * Protects: a `gbrain jobs submit embed|embed-backfill|embed-catch-up` job stops at an amount only when the user set one
 * (--max-usd or a preapproval), so its question and stderr note name no cap otherwise; `gbrain embed --background` stores
 * every cap on the job, so it keeps the cap and names it. PGLite; no provider is called.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { requireEmbedBackfillConsent } from '../src/core/embed-consent.ts';
import { LAST_CALL_NOTE } from '../src/core/consent.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test-key' } });
}, 60_000);
afterAll(async () => { resetGateway(); await engine.disconnect(); });

const approve = (args: string[], how: { queued?: boolean; capOnlyWhenSet?: boolean }) => requireEmbedBackfillConsent(engine, {
  command: 'embed', argv: ['gbrain', 'embed'], args, scope: { unestimated: true, noImages: true }, ...how });
const submit = (args: string[]) => approve(args, { queued: true, capOnlyWhenSet: true });

test('the question names no cap, because the queued job has none', async () => {
  const refused = await submit([]).catch(e => e as { consent: { user_message: string } });
  const question = (refused as { consent: { user_message: string } }).consent.user_message;
  expect(question).toContain('this approval sets no cap on the job (set one with --max-usd)');
  expect(question).not.toContain('$5');
  expect(question).not.toContain(LAST_CALL_NOTE);
});

test('--yes approves the job without a cap and says nothing about one', async () => {
  const written: string[] = [];
  const spy = spyOn(process.stderr, 'write').mockImplementation(((line: string) => { written.push(String(line)); return true; }) as never);
  try { expect(await submit(['--yes'])).toMatchObject({ cap_usd: null, cap_source: null, via: 'yes' }); } finally { spy.mockRestore(); }
  expect(written.join('')).not.toContain('cap');
});

test('a cap the user sets is approved as before; a background run and a run in this process keep the default cap', async () => {
  expect(await submit(['--max-usd', '2'])).toMatchObject({ cap_usd: 2, cap_source: 'user' });
  expect(await approve(['--yes'], { queued: true })).toMatchObject({ cap_usd: 5, cap_source: 'default' });
  expect(await approve(['--yes'], {})).toMatchObject({ cap_usd: 5, cap_source: 'default' });
  const asked = await approve([], { queued: true }).catch(e => e as { consent: { user_message: string } });
  expect((asked as { consent: { user_message: string } }).consent.user_message).toContain(`This approves $5.00. ${LAST_CALL_NOTE}`);
});
