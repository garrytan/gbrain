import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { __correctFaults, localRulesCtx, runCorrect } from '../src/core/rules/correct.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let homeDir: string;

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'gbrain-correct-superseded-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('sync.write_through', 'false');
  await handleToolCall(engine, 'put_page', {
    slug: 'people/alice-example',
    content: '---\ntitle: Alice Example\ntype: person\n---\nAlice.\n',
  });
}, 120_000);

afterAll(async () => {
  __correctFaults.before = undefined;
  await engine.disconnect();
  rmSync(homeDir, { recursive: true, force: true });
});

describe('#11814: correct finishes when replace target was already superseded', () => {
  test('resuming a correction whose replace target was superseded marks fact step already=true', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const remembered = (await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice lives in Portland',
        provenance: 'note',
      })) as { id: number | string };
      const targetId = String(remembered.id);
      const ctx = localRulesCtx(engine, 'default');

      // Interrupt right before the fact step so the rule step commits and receipt stays partial
      let paused = false;
      __correctFaults.before = async (step) => {
        if (step === 'fact' && !paused) {
          paused = true;
          throw new Error('simulated pause before fact replace');
        }
      };

      const first = await runCorrect(ctx, {
        title: 'Check city before saving',
        rule: 'Always verify current city before recording residence.',
        fact_id: targetId,
        replacement: 'Alice lives in Seattle',
        provenance: 'correction',
      }).catch(() => null);
      __correctFaults.before = undefined;

      // Read the partial receipt id from persisted receipts
      const receipts = await engine.executeRaw<{ slug: string; compiled_truth: string }>(
        "SELECT slug, compiled_truth FROM pages WHERE slug LIKE 'rules/%' AND deleted_at IS NULL",
      );
      expect(receipts.length).toBeGreaterThan(0);
      const match = /receipt:\s*([a-z0-9-]+)/i.exec(receipts[0]!.compiled_truth) ??
        await engine.executeRaw<{ id: string }>("SELECT frontmatter->>'receipt' AS id FROM pages WHERE slug = $1", [receipts[0]!.slug]).then(r => [null, r[0]?.id]);
      const receiptId = first ? (first as { receipt_id: string }).receipt_id : String(match?.[1] ?? '');
      expect(receiptId.length).toBeGreaterThan(0);

      // Concurrently supersede the target fact outside the correction
      await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice lives in Denver',
        replaces: targetId,
        provenance: 'other-write',
      });

      // Resuming the receipt must finish cleanly with fact.already === true
      const resumed = (await runCorrect(ctx, { receipt_id: receiptId })) as {
        state: string;
        steps: { fact?: { already?: boolean; state?: string } };
      };
      expect(resumed.state).toBe('complete');
      expect(resumed.steps.fact?.already).toBe(true);
    });
  }, 60_000);
});
