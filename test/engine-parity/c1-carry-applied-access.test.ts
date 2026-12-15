/**
 * c1 carry: an MCP search by a restricted caller reports the same _meta.access on every engine. appliedAccessSummary
 * (src/core/access/caller.ts) read the applied policy revisions with raw SQL inside a catch, so on Rust policy_rev
 * became null and dispatch left the whole block out. Real engines, through the MCP dispatcher; no seam.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { ACCESS_RESTRICTIONS_KEY } from '../../src/core/search/private-visibility.ts';
import { listAppliedPolicyRevisions } from '../../src/core/engine-sql/access-policy.ts';
import { parityArms, resetArm } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const { arms, parityTest } = parityArms(testBackends());

/** A brain with access restrictions, so a remote caller is restricted; revisions 1 and 2 of its policy, only 1 applied. */
async function seed(engine: BrainEngine): Promise<void> {
  await engine.setConfig(ACCESS_RESTRICTIONS_KEY, '1');
  await engine.putPage('notes/zephyr', { type: 'note', title: 'Zephyr', compiled_truth: 'A zephyr note.', timeline: '' });
  await engine.ensureAccessPolicyState('default');
  for (const revision of [1, 2]) {
    await engine.insertAccessPolicyRevision({ source_id: 'default', revision, rules: [], digest: 'c1-' + revision, change_kind: 'unchanged',
      origin: 'fixture', operation_id: null, proposed_by: null, approved_by: null, approved: false });
  }
  await engine.markAccessRevisionsApplied('default', 1);
}

test('MCP search: a restricted caller gets the same _meta.access on every arm', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-applied-access-'));
  try {
    await withEnv({ GBRAIN_BACKUP_CHECK: 'off', GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_HOME: home }, async () => {
      for (const arm of arms()) {
        await resetArm(arm);
        await seed(arm.engine);
        const opts = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'], config: { engine: arm.backend } };
        const out = await dispatchToolCall(arm.engine, 'search', { query: 'zephyr' }, opts as never) as { _meta?: { access?: unknown } };
        expect({ backend: arm.backend, access: out._meta?.access ?? 'absent' }).toEqual({ backend: arm.backend,
          access: { member: null, groups: [], audience: null, policy_rev: { default: 1 }, relaxation: 'none' } });
      }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);

test('the member sends the raw read caller.ts sent, byte for byte, with no binds', async () => {
  const calls: unknown[][] = [];
  await listAppliedPolicyRevisions({ executeRaw: async (...args: unknown[]) => { calls.push(args); return []; } } as never);
  expect(calls).toEqual([[`SELECT s.source_id, (SELECT r.revision FROM access_policy_revisions r WHERE r.source_id = s.source_id AND r.applied_at IS NOT NULL
          ORDER BY r.revision DESC LIMIT 1) AS rev FROM access_policy_state s ORDER BY s.source_id`]]);
});

parityTest('listAppliedPolicyRevisions gives null before an apply and the newest applied revision after', { methods: ['listAppliedPolicyRevisions', 'ensureAccessPolicyState', 'insertAccessPolicyRevision', 'markAccessRevisionsApplied', 'putPage', 'setConfig'] }, async (engine) => {
  const read = async () => (await engine.listAppliedPolicyRevisions()).map(r => ({ source_id: r.source_id, rev: r.rev === null ? null : Number(r.rev) }));
  await engine.ensureAccessPolicyState('default');
  const before = await read();
  await seed(engine);
  const seen = { before, after: await read() };
  expect(seen).toEqual({ before: [{ source_id: 'default', rev: null }], after: [{ source_id: 'default', rev: 1 }] });
  return seen;
});
