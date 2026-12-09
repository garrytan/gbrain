/**
 * A group revoked while an append request is in flight must not wedge the
 * write queue: the in-flight append settles inside its wait bound, and the
 * queue still serves a follow-up write inside the same bound. Each test runs
 * against its own engine — one shared PGLite engine created in beforeAll and
 * reset per test, and a per-test isolated PostgreSQL database
 * (test/helpers/persistence-postgres.ts, which answers the concurrent case
 * with a real second connection). No source changes.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { addMember, addGroup, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

const ERIN = 'erin-example';
const GROUP = 'team-wedge';
const CITED = 'notes/wedge-cited';
const TARGET = 'notes/wedge-target';

let pgliteEngine: PGLiteEngine;

beforeAll(async () => {
  pgliteEngine = new PGLiteEngine();
  await pgliteEngine.connect({ engine: 'pglite' } as never);
  await pgliteEngine.initSchema();
}, 180_000);

afterAll(async () => { await pgliteEngine?.disconnect(); });

/**
 * Per-test fixture: fresh per-test data (resetPgliteState on the shared PGLite
 * engine; each PostgreSQL test gets its own isolated database from
 * `isolatedPersistencePostgres`).
 */
async function fixture(kind: TestBackend, run: (engine: BrainEngine) => Promise<void>): Promise<void> {
  if (kind === 'postgres') {
    const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    try { await run(isolated.engine); } finally { await isolated.close(); }
  } else {
    await resetPgliteState(pgliteEngine);
    await run(pgliteEngine);
  }
}

async function setup(engine: BrainEngine): Promise<Record<string, unknown>> {
  await engine.setConfig('sync.write_through', 'false');
  await addMember(engine, ERIN);
  await addGroup(engine, GROUP, [ERIN]);
  const minted = await mintLegacyToken(engine, { name: `wedge-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ERIN });
  await engine.putPage(CITED, { type: 'note', title: 'Cited', compiled_truth: 'A substantive team-only cited body. '.repeat(2), timeline: '', frontmatter: { readable_by: [`group:${GROUP}`] } }, { sourceId: 'default' });
  await engine.putPage(TARGET, { type: 'note', title: 'Target', timeline: '', compiled_truth: `Intro line.\n**2026-12-01** | ${CITED} — Team-only cited detail kept in the tail.`, frontmatter: { readable_by: [ERIN] } }, { sourceId: 'default' });
  return { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id: ERIN, groups: [GROUP] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
}

const BOUND_MS = 30_000;
/** Run `work`, but never longer than BOUND_MS: a wedged queue must fail the bound, not the test runner. */
async function bounded<T>(work: () => Promise<T>): Promise<{ done: true; value: T } | { done: false }> {
  const guard = new Promise<'bound'>(resolve => setTimeout(() => resolve('bound'), BOUND_MS));
  const value = await Promise.race([work().then(value => ({ done: true as const, value })), guard]);
  return value === 'bound' ? { done: false } : value;
}

const remote = (engine: BrainEngine, auth: Record<string, unknown>) =>
  ({ remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] }) as never;

for (const kind of testBackends()) {
  test(`a group revoked while an append waits does not wedge the queue (${kind})`, async () => {
    await fixture(kind, async engine => {
      const auth = await setup(engine);
      const out = dispatchToolCall(engine, 'append_page', { slug: TARGET, text: 'Another appended line.', request_id: randomUUID(), wait_ms: 3_000 }, remote(engine, auth));
      await new Promise(resolve => setTimeout(resolve, 250));
      const revoked = await bounded(() => engine.executeRaw('DELETE FROM access_group_members WHERE group_id=$1 AND member_id=$2', [GROUP, ERIN]) as Promise<unknown>);
      const settled = await bounded(() => out.then(o => ({ isError: o.isError === true, text: o.content.map(p => p.text).join('\n') })));
      console.log(`WEDGE_${kind}`, JSON.stringify({
        revokeSettled: revoked.done,
        appendSettled: settled.done,
        append: settled.done ? (settled as { value: { isError: boolean; text: string } }).value : `WEDGED past ${BOUND_MS}ms`,
      }));
      expect(settled.done).toBe(true);
      // The queue must still serve a follow-up write inside the bound.
      const after = await bounded(() => dispatchToolCall(engine, 'append_page', { slug: TARGET, text: 'Follow-up line.', request_id: randomUUID() }, remote(engine, auth)));
      console.log(`WEDGE_FOLLOWUP_${kind}`, JSON.stringify({ settled: after.done }));
      expect(after.done).toBe(true);
      await disposePersistenceConsumer(engine);
    });
  }, 120_000);
}
