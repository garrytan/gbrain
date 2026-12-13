/**
 * BrainEngine parity: `sync_brain` over a stdio server started for a member (`gbrain serve --stdio-member <id>`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `sync_brain` is a host-only operation. An HTTP caller and a local `--as <member>` preview are told there
 *    is no such tool (unknown_tool). A stdio server started for a member that is not the brain owner is refused the
 *    same way (fail closed: a member that is unknown, or a brain with no owner, is not the owner either). A stdio
 *    server started for the owner, and the unbound local stdio admin pipe, still reach the handler: a `__all__` source
 *    id is refused there with invalid_params and the sources_list fix. The same on every engine arm.
 *  - Regression: the handler skipped its member refusal for every stdio call, so a stdio server started for a
 *    non-owner member ran the host's sync (here, reached its source validation) instead of being refused.
 *  - Why existing coverage misses it: sync-brain-stdio-admin.test.ts runs only the unbound stdio pipe, and
 *    as-preview-sync-brain-refusal.test.ts runs only HTTP and --as callers; neither sets a stdio member.
 *  - Seam: none. Real engines and the real dispatcher; the `__all__` source id stops a reached handler before any sync.
 */
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { asText } from '../helpers/as-cli.ts';

const { parityTest } = parityArms(testBackends());

const OWNER = 'owner-example';
const MEMBER = 'bob-example';

/** unknown_tool when refused, invalid_params when the handler's source validation was reached, else the raw text. */
function outcome(text: string): string {
  if (text.includes('unknown_tool') && text.includes('Unknown tool: sync_brain')) return 'unknown_tool';
  if (text.includes('invalid_params') && text.includes('sources_list')) return 'invalid_params';
  return text;
}

async function call(engine: BrainEngine, transport: 'stdio' | 'http', stdioMember?: string): Promise<string> {
  __resetPrivateVisibilityCacheForTests();
  const params = { source_id: '__all__', dry_run: true, no_pull: true, no_embed: true };
  return outcome(asText(await dispatchToolCall(engine, 'sync_brain', params, {
    remote: true, transport, takesHoldersAllowList: ['world'], sourceId: 'default',
    ...(stdioMember !== undefined ? { stdioMember } : {}),
  })));
}

parityTest('a stdio server started for a non-owner member is refused sync_brain as HTTP is; the owner and the unbound pipe reach it', {
  methods: ['getConfig', 'setConfig'],
}, async (engine) => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-sync-stdio-member-'));
  try {
    return await withEnv({ GBRAIN_HOME: home }, async () => {
      await engine.setConfig('embedding_disabled', 'true');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      const noOwner = { member: await call(engine, 'stdio', MEMBER), unbound: await call(engine, 'stdio') };
      await setOwner(engine, OWNER);
      const seen = {
        noOwner,
        http: await call(engine, 'http'),
        member: await call(engine, 'stdio', MEMBER),
        unknownMember: await call(engine, 'stdio', 'nobody-example'),
        owner: await call(engine, 'stdio', OWNER),
        unbound: await call(engine, 'stdio'),
      };
      expect(seen).toEqual({
        noOwner: { member: 'unknown_tool', unbound: 'invalid_params' },
        http: 'unknown_tool',
        member: 'unknown_tool',
        unknownMember: 'unknown_tool',
        owner: 'invalid_params',
        unbound: 'invalid_params',
      });
      __resetPrivateVisibilityCacheForTests();
      return seen;
    });
  } finally {
    __resetPrivateVisibilityCacheForTests();
    rmSync(home, { recursive: true, force: true });
  }
});
