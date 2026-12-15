/**
 * c1 carry: an MCP search by a restricted caller reports the same _meta.access on every engine.
 *
 *  - Contract: appliedAccessSummary (src/core/access/caller.ts) reads the newest applied policy revision of each source
 *    with access state, and dispatch attaches it as _meta.access.policy_rev (src/mcp/dispatch.ts, lean-meta.ts).
 *  - Regression: the read was raw SQL inside a catch, so the Rust engine refused it, policy_rev became null and the
 *    whole _meta.access block was left out of a Rust search.
 *  - Seam: none. Real engines, through the MCP dispatcher.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { ACCESS_RESTRICTIONS_KEY } from '../../src/core/search/private-visibility.ts';
import { parityArms, resetArm } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const { arms } = parityArms(testBackends());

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
