/**
 * A standing rule that only its member may read is told to nobody else: not by the reason of the fact it withdraws, and
 * not by the write receipts of members who use one machine over stdio.
 *
 * PGLite, and Postgres with DATABASE_URL. No model calls. Made-up names.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const kind of testBackends()) describe(`[${kind}] a rule that only its member may read`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  const as = async (stdioMember: string | undefined, op: string, params: Record<string, unknown>) => {
    const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'stdio', sourceId: 'default', ...(stdioMember ? { stdioMember } : {}) } as never);
    return JSON.parse(out.content[0]!.text) as any;
  };
  const fact = async (member: string, text: string, entity: string) => String((await as(member, 'remember', { fact: text, entity, provenance: 'a talk', visibility: 'world' })).id);

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    for (const id of ['alice-example', 'bob-example']) await addMember(engine, id, { remote: false });
    await setOwner(engine, 'alice-example');
  }, 120_000);
  afterAll(() => close());

  test('the fact that it withdraws does not quote it; a rule for everybody is quoted as before', async () => {
    for (const [scope, quoted] of [['me', false], ['team', true]] as const) {
      const entity = `things/lift-${scope}`;
      const done = await as('alice-example', 'correct', { rule: `Keep the brindlewick ${scope} sale quiet.`, scope, fact_id: await fact('alice-example', `The ${scope} lift is run by Erin`, entity) });
      expect(done).toMatchObject({ state: 'committed', effect: { fact: 'withdrawn' } });
      const [found] = (await as('bob-example', 'recall', { entity, include_expired: true })).facts as Array<{ context: string }>;
      expect(found!.context).toContain('forgotten: corrected');
      expect(found!.context.includes('brindlewick')).toBe(quoted);
    }
  }, 60_000);

  test('another member on the same machine neither lists, reads, cancels nor resumes what it wrote', async () => {
    const rule = 'Keep the quillfeather sale quiet.';
    const done = await as('alice-example', 'correct', { rule, fact_id: await fact('alice-example', 'The barn is run by Erin', 'things/barn') });
    expect(done.state).toBe('committed');
    const mine = (await as('alice-example', 'list_write_requests', {})).requests as Array<{ request_id: string; client_request_id: string }>;
    const own = mine.find(r => r.client_request_id === `${done.receipt_id}.fact`)!;
    expect(await as('alice-example', 'correct', { receipt_id: done.receipt_id })).toMatchObject({ state: 'committed' });
    expect(await as('alice-example', 'get_write_request', { request_id: own.request_id })).toMatchObject({ state: 'committed' });
    for (const other of ['bob-example', undefined]) {
      const listed = JSON.stringify(await as(other, 'list_write_requests', { limit: 100 }));
      expect(listed).not.toContain('quillfeather');
      expect(listed).not.toContain(done.receipt_id);
      expect((await as(other, 'get_write_request', { request_id: own.request_id })).error).toBe('not_found');
      expect((await as(other, 'cancel_write_request', { request_id: own.request_id })).error).toBe('not_found');
      for (const resume of [undefined, true]) expect((await as(other, 'correct', { receipt_id: done.receipt_id, ...(resume ? { resume } : {}) })).error).toBe('correct_receipt_not_found');
    }
    await as(undefined, 'remember', { fact: 'The quillfeather hall is let', entity: 'things/hall', provenance: 'a talk', visibility: 'world' });
    const [machines] = (await as(undefined, 'list_write_requests', {})).requests as Array<{ request_id: string }>;
    const ruled = await as(undefined, 'correct', { rule: 'Keep the quillfeather hall quiet.', scope: 'team' });
    expect(await as(undefined, 'correct', { receipt_id: ruled.receipt_id })).toMatchObject({ receipt_id: ruled.receipt_id });
    expect(await as(undefined, 'get_write_request', { request_id: machines!.request_id })).toMatchObject({ operation: 'remember' });
    expect((await as('bob-example', 'get_write_request', { request_id: machines!.request_id })).error).toBe('not_found');
    expect((await as('bob-example', 'correct', { receipt_id: ruled.receipt_id })).error).toBe('correct_receipt_not_found');
    await as('bob-example', 'remember', { fact: 'Bob fixes the gate', provenance: 'a talk', share: true });
    const [bobs] = (await as('bob-example', 'list_write_requests', {})).requests as Array<{ request_id: string }>;
    expect(await as('bob-example', 'get_write_request', { request_id: bobs!.request_id })).toMatchObject({ operation: 'remember', state: 'committed' });
  }, 60_000);
});
