/**
 * BrainEngine parity — value ledger reads (GST-4183): ledger_entries, get_action and the minutes totals.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the ledger's reads (listLedgerEntries, getLedgerAction, ledgerReport) over agent_action pages written with
 *    putPage return the same entries, order, cursor pages, minutes totals and refusal on every engine arm (PGLite
 *    always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1).
 *  - Regression: an engine whose slug-ordered listPages (slugPrefix, slugAfter, omitBodies) skips, repeats or reorders
 *    action pages, or whose getPage drops nested frontmatter, would show a different time-saved total or list, or lose
 *    an action on read-back.
 *  - Why existing coverage misses it: test/action-ledger.test.ts and test/ledger-minutes-readback.test.ts run PGLite
 *    and Postgres only; no case compares the Rust engine.
 *  - Seam: none. Real engines, typed methods only; the ledger code adds no SQL.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { getLedgerAction, ledgerReader, ledgerReport, listLedgerEntries } from '../../src/core/ledger/store.ts';
import { actionTimeKey } from '../../src/core/ledger/action.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const AT = Date.UTC(2026, 2, 10, 12, 0, 0);
const IDS = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'cccccccccccccccc', 'dddddddddddddddd'].map((rest, i) => actionTimeKey(new Date(AT + i * 60_000)) + rest);

function actionPage(i: number, over: Record<string, unknown>) {
  const at = new Date(AT + i * 60_000).toISOString();
  return {
    type: 'agent_action' as never, title: `action ${i}`, compiled_truth: `action ${i}`,
    frontmatter: { type: 'agent_action', visibility: 'private', action: { verb: 'cancel', status: 'done', at, summary: `Action ${i}`, counterparty: 'acme-example', actor: 'owner:local' },
      evidence: [], approval: { by: 'owner' }, claim_basis: 'estimated', ...over },
  };
}

describe('engine parity: value ledger reads', () => {
  parityTest(
    'ledger_entries, get_action and the minutes totals read the same actions on every engine',
    { methods: ['putPage', 'listPages', 'getPage'] },
    async (engine: BrainEngine) => {
      const slugs = IDS.map(id => `actions/2026/03/${id}`);
      await engine.putPage(slugs[0]!, actionPage(0, { minutes_saved: 30 }));
      await engine.putPage(slugs[1]!, actionPage(1, { minutes_saved: 45, minutes_confirmed: true, claim_basis: 'user_confirmed', money: { currency: 'USD', saved: 12, saved_period: 'monthly' } }));
      await engine.putPage(slugs[2]!, actionPage(2, { minutes_saved: 600, readable_by: ['alice-example'] }));
      await engine.putPage(slugs[3]!, actionPage(3, { action: { verb: 'send', status: 'proposed', at: new Date(AT + 3 * 60_000).toISOString(), summary: 'Action 3', harness: 'harness-a', actor: 'owner:local' } }));
      const ctx = { engine, config: { engine: 'pglite' }, remote: false, dryRun: false, sourceId: 'default', logger: { info: () => {}, warn: () => {}, error: () => {} } } as unknown as OperationContext;
      const window = { since: new Date(AT - 3600_000), until: new Date(AT + 3600_000) };
      const page1 = await listLedgerEntries(engine, ledgerReader(false), { ...window, limit: 2 });
      const page2 = page1.state === 'complete' && page1.next_cursor ? await listLedgerEntries(engine, ledgerReader(false), { ...window, limit: 2, cursor: page1.next_cursor }) : null;
      const filtered = await listLedgerEntries(engine, ledgerReader(false), { ...window, limit: 50, verb: 'send', harness: 'harness-a' });
      const totals = await ledgerReport(engine, ledgerReader(false), window, new Date(AT + 3600_000));
      const one = await getLedgerAction(ctx, { action_id: slugs[1]! });
      const missing = await getLedgerAction(ctx, { action_id: `actions/2026/03/${actionTimeKey(new Date(AT))}eeeeeeeeeeeeeeee` }).then(() => null, (e: { code?: string }) => e.code);
      expect(totals.state).toBe('complete');
      expect(page1.state === 'complete' && page2?.state === 'complete' ? [page1.entries.length, page2.entries.length, page1.matched] : null).toEqual([2, 2, 4]);
      return { page1, page2, filtered, minutes: totals.state === 'complete' ? totals.totals.minutes : null, one, missing };
    },
  );
});
