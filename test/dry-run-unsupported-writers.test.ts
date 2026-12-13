/**
 * Every MCP operation accepts `dry_run` (findUnknownParams allowlists it) and
 * dispatch turns it into ctx.dryRun. These writers had no preview path, so a
 * `dry_run: true` call wrote for real: a household record, a pinned question,
 * a muted notice, a source, an ontology fact, the onboarding stop and a
 * proposal answer. They now refuse the preview and change nothing.
 *
 * Protects: each call answers invalid_params naming dry_run, and the stored
 * state (every table's rows and the notice mute file) is unchanged; the same
 * call without dry_run still writes. Fails when a handler ignores ctx.dryRun.
 * PGLite, trusted local caller (`gbrain call`), plus the remote stdio caller
 * for the two writers it can reach.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { mutedNoticeCodes } from '../src/core/notice-ledger.ts';

let engine: PGLiteEngine;
const COUNTERS = /^(planner_stats_deltas|persistence_counters|persistence_local_writers|mcp_request_log)$/;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

async function state(): Promise<string> {
  const tables = await engine.executeRaw<{ t: string }>(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`);
  const parts: string[] = [];
  for (const { t } of tables) {
    if (COUNTERS.test(t)) continue;
    const [row] = await engine.executeRaw<{ h: string }>(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM "${t}" x`);
    parts.push(`${t}=${row!.h}`);
  }
  parts.push(`muted=${[...mutedNoticeCodes()].join(',')};stdio=${[...mutedNoticeCodes('stdio')].join(',')}`);
  return parts.join('\n');
}

function body(res: { content?: { text?: string }[] }): Record<string, unknown> {
  return JSON.parse(res.content?.[0]?.text ?? '{}');
}

async function call(name: string, params: Record<string, unknown>, remote = false) {
  return dispatchToolCall(engine, name, params, { remote, transport: 'stdio', sourceId: 'default' } as never);
}

async function expectRefusedUnchanged(name: string, params: Record<string, unknown>, remote = false) {
  const before = await state();
  const res = await call(name, { ...params, dry_run: true }, remote);
  const out = body(res);
  expect(res.isError).toBe(true);
  expect(out.code).toBe('invalid_params');
  expect(String(out.message)).toContain(`${name} does not support dry_run`);
  expect(await state()).toBe(before);
}

describe('writers without a preview refuse dry_run and change nothing', () => {
  const bill = { kind: 'bill', title: 'Water bill', due: '2027-01-15' };

  test('household_add', async () => { await expectRefusedUnchanged('household_add', bill); });

  test('household_mark on an existing record', async () => {
    const made = await call('household_add', bill);
    expect(made.isError).toBeFalsy();
    await expectRefusedUnchanged('household_mark', { slug: 'household/money/bill/water-bill', event: 'paid' });
  });

  test('household_replace', async () => { await expectRefusedUnchanged('household_replace', {}); });

  test('questions_pin', async () => { await expectRefusedUnchanged('questions_pin', { question: 'What is due this week?' }); });

  test('questions_unpin on an existing pin', async () => {
    const pinned = body(await call('questions_pin', { question: 'What changed this week?' }));
    const id = (pinned.receipt as { id: string }).id;
    expect(id).toContain('questions/');
    await expectRefusedUnchanged('questions_unpin', { id });
  });

  test('mute_notice, local and remote', async () => {
    await expectRefusedUnchanged('mute_notice', { code: 'alias_fanout' });
    await expectRefusedUnchanged('mute_notice', { code: 'alias_fanout' }, true);
  });

  test('onboarding_off', async () => { await expectRefusedUnchanged('onboarding_off', {}); });

  test('propose_decide', async () => { await expectRefusedUnchanged('propose_decide', { signal: 'owe_reply', decision: 'declined' }); });

  test('sources_add', async () => { await expectRefusedUnchanged('sources_add', { id: 'example-notes', path: '/tmp/example-notes' }); });

  test('ontology_propose, local and remote', async () => {
    const fact = { entity: 'people/alice-example', dimension: 'role', value: 'advisor' };
    await expectRefusedUnchanged('ontology_propose', fact);
    await expectRefusedUnchanged('ontology_propose', fact, true);
  });

  test('without dry_run the same writers still write', async () => {
    const before = await state();
    const res = await call('mute_notice', { code: 'alias_fanout' });
    expect(res.isError).toBeFalsy();
    expect(mutedNoticeCodes().has('alias_fanout')).toBe(true);
    expect(await state()).not.toBe(before);
  });
});
