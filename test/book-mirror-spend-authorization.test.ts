/**
 * book-mirror stores the user's approval on every chapter subagent it queues.
 *
 * Protects: the approved total reaches the worker (one group shared by all
 * children, `of` = chapters), and a rerun reports the kept authorization of
 * still-queued children with the cancel-and-resubmit commands. Regression
 * that fails it: the consent Authorization discarded before submission.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { prepareBookMirrorPublication, runBookMirrorCmd } from '../src/commands/book-mirror.ts';
import { operations } from '../src/core/operations.ts';
import { reserveGroup, settle } from '../src/core/minions/budget-meter.ts';
import { parseSpendAuthorization } from '../src/core/minions/spend-authorization.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  dir = mkdtempSync(join(tmpdir(), 'gbrain-book-mirror-spend-'));
  writeFileSync(join(dir, '01-one.txt'), 'Chapter one text about patience and long games.');
  writeFileSync(join(dir, '02-two.txt'), 'Chapter two text about compounding small advantages.');
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

async function run(args: string[], out: string[] = []): Promise<string> {
  const err: string[] = [];
  const spies = [
    spyOn(process.stderr, 'write').mockImplementation(((c: string) => { err.push(String(c)); return true; }) as never),
    spyOn(process.stdout, 'write').mockImplementation(((c: string) => { out.push(String(c)); return true; }) as never),
  ];
  try {
    await withEnv({ GBRAIN_HOME: dir, GBRAIN_INTERACTIVE: undefined }, () => runBookMirrorCmd(engine, args));
  } finally { for (const s of spies) s.mockRestore(); }
  return err.join('');
}

describe('book-mirror spend authorization', () => {
  test('every child row carries the authorization and the same group', async () => {
    const stderr = await run(['--chapters-dir', dir, '--slug', 'a-book', '--model', 'anthropic:claude-opus-4-7', '--yes']);
    const rows = await engine.executeRaw<{ spend_authorization: unknown; data: unknown }>(
      `SELECT spend_authorization, data FROM minion_jobs WHERE name = 'subagent' ORDER BY id`);
    expect(rows).toHaveLength(2);
    const records = rows.map(r => parseSpendAuthorization(r.spend_authorization)!);
    expect(new Set(records.map(r => r.group_id)).size).toBe(1);
    expect(records[0]).toMatchObject({ kind: 'authorized', of: 2, command: 'book-mirror', cap_source: 'derived', via: 'yes' });
    expect(records[0]!.argv).toEqual(['gbrain', 'book-mirror', '--chapters-dir', dir, '--slug', 'a-book', '--model', 'anthropic:claude-opus-4-7']);
    expect(JSON.stringify(rows[0]!.data)).not.toContain('spend_authorization');
    expect(stderr).toContain(`under group ${records[0]!.group_id}`);
  });

  test('a rerun keeps queued children on their authorization and names the cancel-and-resubmit commands', async () => {
    const [{ group_id }] = await engine.executeRaw<{ group_id: string }>(
      `SELECT spend_authorization->>'group_id' AS group_id FROM minion_jobs WHERE name = 'subagent' LIMIT 1`);
    const stderr = await run(['--chapters-dir', dir, '--slug', 'a-book', '--model', 'anthropic:claude-opus-4-7', '--max-usd', '20']);
    expect(stderr).toContain(`keep their earlier authorization: group ${group_id}`);
    expect(stderr).toContain(`gbrain jobs cancel --group ${group_id}`);
    const groups = await engine.executeRaw<{ g: string }>(`SELECT DISTINCT spend_authorization->>'group_id' AS g FROM minion_jobs`);
    expect(groups).toEqual([{ g: group_id }]);
  });

  test('a run that waits for chapters an earlier run queued reports what the chapters spent under the approval they carry', async () => {
    const args = ['--chapters-dir', dir, '--slug', 'a-book', '--model', 'anthropic:claude-opus-4-7', '--max-usd', '20'];
    const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      const [{ group_id, cap }] = await engine.executeRaw<{ group_id: string; cap: number }>(
        `SELECT spend_authorization->>'group_id' AS group_id, (spend_authorization->>'cap_usd')::float8 AS cap FROM minion_jobs WHERE name = 'subagent' LIMIT 1`);
      const paid = await reserveGroup(engine, { budgetKey: `group:${group_id}`, capCents: 100, estimatedCents: 30, model: 'claude-opus-4-7', provider: 'anthropic' });
      await settle(engine, paid.reservationId, 30);
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'completed', result = '{"result":"A mirrored chapter."}'::jsonb WHERE name = 'subagent'`);
      const out: string[] = [];
      const stderr = await run(args, out);
      expect(stderr).toContain(`[spend] book-mirror (earlier approval ${group_id}, in total): spent $0.30 of the approved $${cap.toFixed(2)}.`);
      expect(stderr).not.toContain('spent $0.00');
      expect(JSON.parse(out.join('')).spend).toMatchObject([{ group_id, spent_usd: 0.3 }]);

      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = (SELECT max(id) FROM minion_jobs WHERE name = 'subagent')`);
      const finish = setInterval(() => void engine.executeRaw(
        `UPDATE minion_jobs SET status = 'completed', result = '{"result":"Another chapter."}'::jsonb WHERE name = 'subagent' AND status = 'waiting'`), 100);
      const mixed = await run(args).finally(() => clearInterval(finish));
      expect(mixed).toContain(`(earlier approval ${group_id}, in total): spent $0.30`);
      expect(mixed).toContain('[spend] book-mirror: spent $0.00 of the approved $20.00.');
    } finally { if (tty) Object.defineProperty(process.stdout, 'isTTY', tty); else delete (process.stdout as { isTTY?: boolean }).isTTY; }
  }, 30_000);
});

describe('book-mirror publication refusals name their next step', () => {
  const putPage = operations.find(op => op.name === 'put_page')!;
  const publishWith = async (receipt: unknown) => {
    const spy = spyOn(putPage, 'handler').mockImplementation((async () => receipt) as never);
    try {
      const publish = await prepareBookMirrorPublication(engine, 'media/books/z-book-personalized');
      return await publish('# Z').then(() => null, (e: unknown) => e as Record<string, any>);
    } finally { spy.mockRestore(); }
  };

  test('a pending receipt refuses with the read-only write-request fix', async () => {
    const err = (await publishWith({ request_id: '0192a000-0000-7000-8000-000000000009', state: 'queued', retry_after_ms: 500 }))!;
    expect(err.code).toBe('write_pending');
    expect(err.fix).toMatchObject({ argv: ['gbrain', 'write-request', '--', expect.any(String)], consent: [] });
    expect(err.suggestion).toContain('gbrain write-request --');
    expect(err.writeRequest).toMatchObject({ state: 'queued' });
  });

  test('a missing receipt refuses with a read of the page', async () => {
    const err = (await publishWith({ ok: true }))!;
    expect(err.code).toBe('storage_error');
    expect(err.fix).toMatchObject({ argv: ['gbrain', 'get', '--source', 'default', '--', 'media/books/z-book-personalized'], consent: [] });
  });
});

