/**
 * #14660: withdrawal reach and refusal agreement for unbacked name-tag entities.
 *
 * 1. Protects: remembering a claim on an unbacked name tag (e.g. `carol-example`,
 *    no page) after it was withdrawn for another page-backed entity (`people/alice-example`)
 *    must be refused with `fact_withdrawn` instead of reporting `inserted` while the
 *    insert trigger silently expires the row; forgetting a page-backed fact that also
 *    expires an active copy on a different unbacked name tag must name it in `also_expired`
 *    while leaving same-person tags (`alice-example` for `people/alice-example`) quiet
 *    and keeping member-page withdrawals isolated.
 * 2. Seams: real MCP `dispatchToolCall` (`put_page`, `remember`, `recall`, `forget`) and
 *    `engine.isFactWithdrawn` / `engine.isFactPurged` on PGLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { FACT_WITHDRAWN_MESSAGE, FACT_WITHDRAWN_SUGGESTION } from '../src/core/facts/withdrawal.ts';

let engine: PGLiteEngine;
const CLAIM = 'Prefers tea over coffee in the morning.';

async function call(name: string, params: Record<string, unknown>, opts: { remote?: boolean } = {}) {
  const remote = opts.remote ?? false;
  const res = await dispatchToolCall(engine, name, params, {
    remote,
    ...(remote ? { takesHoldersAllowList: ['world'] } : {}),
    sourceId: 'default',
  });
  return { isError: res.isError === true, body: JSON.parse(res.content[0]!.text!) as Record<string, any> };
}

async function factCount(claim: string): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM facts WHERE source_id=$1 AND fact=$2',
    ['default', claim],
  );
  return Number(row!.n);
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => {
  resetGateway();
  __setEmbedTransportForTests(null);
  await engine.disconnect();
});
beforeEach(async () => {
  await disposePersistenceConsumer(engine);
  await resetPgliteState(engine);
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await call('put_page', {
    slug: 'people/alice-example',
    content: '---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n',
  });
  await call('put_page', {
    slug: 'people/bob-example',
    content: '---\ntitle: Bob Example\ntype: person\n---\n# Bob Example\n',
  });
});

describe('unbacked name-tag withdrawal agreement (#14660)', () => {
  test('forget names another unbacked tag fact it expires, and re-remembering on that tag refuses with fact_withdrawn', async () => {
    const alice = await call('remember', { fact: CLAIM, entity: 'people/alice-example', provenance: 'made-up example' });
    const bob = await call('remember', { fact: CLAIM, entity: 'people/bob-example', provenance: 'made-up example' });
    const carol = await call('remember', { fact: CLAIM, entity: 'Carol Example', provenance: 'made-up example' });

    expect(alice.body).toMatchObject({ status: 'inserted', entity_slug: 'people/alice-example' });
    expect(bob.body).toMatchObject({ status: 'inserted', entity_slug: 'people/bob-example' });
    expect(carol.body).toMatchObject({ status: 'inserted', entity_slug: 'carol-example' });

    const beforeRecall = await call('recall', { entity: 'carol-example' });
    expect(JSON.stringify(beforeRecall.body.facts)).toContain(CLAIM);

    const forgot = await call('forget', { id: alice.body.id, reason: 'no longer true for Alice' });
    expect(forgot.isError).toBe(false);
    expect(forgot.body.expired).toBe(true);
    expect(forgot.body.also_expired).toEqual([{ id: String(carol.body.id), entity_slug: 'carol-example' }]);

    const carolAfterForget = await call('recall', { entity: 'carol-example' });
    expect(carolAfterForget.body.facts ?? []).toEqual([]);

    const bobAfterForget = await call('recall', { entity: 'people/bob-example' });
    expect(JSON.stringify(bobAfterForget.body.facts)).toContain(CLAIM);

    const rowsBefore = await factCount(CLAIM);
    const retry = await call('remember', { fact: CLAIM, entity: 'Carol Example', provenance: 'made-up example' });
    expect(retry.isError).toBe(true);
    expect(retry.body.code).toBe('invalid_params');
    expect(retry.body.message).toBe(FACT_WITHDRAWN_MESSAGE);
    expect(retry.body.suggestion).toBe(FACT_WITHDRAWN_SUGGESTION);
    expect(retry.body.withdrawn).toMatchObject({ subject: 'people/alice-example', visibility: 'world' });
    expect(await factCount(CLAIM)).toBe(rowsBefore);

    // Remote caller also gets fact_withdrawn without leaking withdrawal metadata.
    const remoteRetry = await call('remember', { fact: CLAIM, entity: 'Carol Example', provenance: 'made-up example' }, { remote: true });
    expect(remoteRetry.isError).toBe(true);
    expect(remoteRetry.body.code).toBe('invalid_params');
    expect(remoteRetry.body.message).toBe(FACT_WITHDRAWN_MESSAGE);
    expect(remoteRetry.body.withdrawn).toBeUndefined();
    expect(await factCount(CLAIM)).toBe(rowsBefore);

    // A different claim for Carol still saves and recalls cleanly.
    const other = await call('remember', { fact: 'Cycles to work on Fridays.', entity: 'Carol Example', provenance: 'made-up example' });
    expect(other.isError).toBe(false);
    expect(other.body).toMatchObject({ status: 'inserted', entity_slug: 'carol-example' });
    const carolOther = await call('recall', { entity: 'carol-example' });
    expect(JSON.stringify(carolOther.body.facts)).toContain('Cycles to work on Fridays.');
  });

  test('same-person name tag expires with its page without adding also_expired', async () => {
    const sameClaim = 'Speaks Portuguese fluently.';
    await engine.executeRaw(
      `INSERT INTO facts (source_id, fact, kind, entity_slug, visibility, source, confidence)
       VALUES ('default', $1, 'fact', 'alice-example', 'world', 'test', 1)`,
      [sameClaim],
    );
    const onPage = await call('remember', { fact: sameClaim, entity: 'people/alice-example', provenance: 'made-up example' });
    expect(onPage.isError).toBe(false);

    const forgot = await call('forget', { id: onPage.body.id, reason: 'no longer true' });
    expect(forgot.isError).toBe(false);
    expect(forgot.body.expired).toBe(true);
    expect(forgot.body.also_expired).toBeUndefined();
  });

  test('member-page withdrawal does not block remembering on an unbacked name tag', async () => {
    const memberClaim = 'Prefers sparkling water.';
    await engine.executeRaw(
      `INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash)
       VALUES ('default', 'world', 'memory/members/alice-example', gbrain_fact_fingerprint($1))`,
      [memberClaim],
    );
    expect(await engine.isFactWithdrawn('default', 'world', memberClaim, 'carol-example', null)).toBe(false);

    const saved = await call('remember', { fact: memberClaim, entity: 'Carol Example', provenance: 'made-up example' });
    expect(saved.isError).toBe(false);
    expect(saved.body).toMatchObject({ status: 'inserted', entity_slug: 'carol-example' });
    const recalled = await call('recall', { entity: 'carol-example' });
    expect(JSON.stringify(recalled.body.facts)).toContain(memberClaim);
  });

  test('engine.isFactWithdrawn and engine.isFactPurged match unbacked tags like the DB guards while leaving backed and null entities scoped', async () => {
    await engine.executeRaw(
      `INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash)
       VALUES ('default', 'world', 'people/alice-example', gbrain_fact_fingerprint($1))`,
      [CLAIM],
    );
    expect(await engine.isFactWithdrawn('default', 'world', CLAIM, 'carol-example', null)).toBe(true);
    expect(await engine.isFactWithdrawn('default', 'world', CLAIM, 'people/bob-example', null)).toBe(false);
    expect(await engine.isFactWithdrawn('default', 'world', CLAIM, null, null)).toBe(false);

    const purgedClaim = 'Used to work at Northstar Example.';
    await engine.executeRaw(
      `INSERT INTO fact_purges(source_id, visibility, subject, fact_hash)
       VALUES ('default', 'world', 'people/alice-example', gbrain_fact_fingerprint($1))`,
      [purgedClaim],
    );
    expect(await engine.isFactPurged('default', 'world', purgedClaim, 'carol-example')).toBe(true);
    expect(await engine.isFactPurged('default', 'world', purgedClaim, 'people/bob-example')).toBe(false);
    expect(await engine.isFactPurged('default', 'world', purgedClaim, null)).toBe(false);
  });
});
