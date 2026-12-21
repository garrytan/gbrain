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

      let paused = false;
      __correctFaults.before = async (step) => {
        if (step === 'fact' && !paused) {
          paused = true;
          throw new Error('simulated pause before fact replace');
        }
      };

      const first = (await runCorrect(ctx, {
        rule: 'Always verify current city before recording residence.',
        fact_id: targetId,
        corrected_fact: 'Alice lives in Seattle',
        provenance: 'correction',
      })) as { receipt_id: string; state: string };
      __correctFaults.before = undefined;
      expect(first.state).toBe('partial');
      const storedReceipt = JSON.parse((await engine.getConfig(`correct.receipt.${first.receipt_id}`)) ?? '{}') as {
        fact?: { action?: string };
      };
      expect(storedReceipt.fact?.action).toBe('replace');

      // Concurrently supersede the target fact outside the correction
      await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice lives in Denver',
        replaces: targetId,
        provenance: 'other-write',
      });

      // Resuming the receipt must finish cleanly instead of sticking at target_superseded
      const resumed = (await runCorrect(ctx, { receipt_id: first.receipt_id, resume: true })) as {
        state: string;
        effect?: { fact?: string };
      };
      expect(resumed.state).toBe('committed');
      expect(resumed.effect?.fact).toBe('already_withdrawn');
    });
  }, 60_000);
});
