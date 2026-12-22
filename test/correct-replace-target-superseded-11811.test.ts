import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { __correctFaults, approveRule, localRulesCtx, runCorrect } from '../src/core/rules/correct.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let homeDir: string;

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'gbrain-correct-superseded-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('sync.write_through', 'false');
  await engine.executeRaw(
    "INSERT INTO oauth_clients(client_id, client_name, scope, source_id) VALUES ('wave1-agent', 'Wave1 Agent', 'read write', 'default')",
  );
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

  test('approveRule refuses before prompting when an external writer superseded the replace target', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const remembered = (await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice is CTO',
        provenance: 'note',
      })) as { id: number | string };
      const targetId = String(remembered.id);
      const remoteCtx = {
        ...localRulesCtx(engine, 'default'),
        remote: true,
        auth: {
          token: 'agent-token',
          clientId: 'wave1-agent',
          principal: { kind: 'oauth_client' as const, id: 'wave1-agent' },
          scopes: ['read', 'write'],
          sourceId: 'default',
          allowedSources: ['default'],
        },
      };
      const proposed = (await runCorrect(remoteCtx as never, {
        rule: 'Always check executive title before recording.',
        fact_id: targetId,
        corrected_fact: 'Alice is VP Engineering',
        provenance: 'correction',
      })) as { rule_id: string; state: string };
      expect(proposed.state).toBe('proposed');

      const competing = (await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice is Interim CTO',
        replaces: targetId,
        provenance: 'other-write',
      })) as { id: number | string };

      const snap = await engine.readPageSnapshot(`rules/${proposed.rule_id}`, { sourceId: 'default' });
      let prompted = false;
      await expect(approveRule(engine, `${proposed.rule_id}@${snap!.revision}`, {
        sourceId: 'default',
        proof: (digest) => {
          prompted = true;
          return { method: 'terminal', digest, at: new Date().toISOString(), by: 'owner' };
        },
      })).rejects.toThrow(new RegExp(`superseded by fact ${competing.id}`));
      expect(prompted).toBe(false);
    });
  }, 60_000);

  test('first execution of step fact does not silently drop corrected_fact when target is superseded before step fact runs', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const remembered = (await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice works in Austin',
        provenance: 'note',
      })) as { id: number | string };
      const targetId = String(remembered.id);
      const ctx = localRulesCtx(engine, 'default');

      __correctFaults.before = async (step) => {
        if (step === 'fact') {
          __correctFaults.before = undefined;
          await handleToolCall(engine, 'remember', {
            entity: 'people/alice-example',
            fact: 'Alice works in Boston',
            replaces: targetId,
            provenance: 'other-write',
          });
        }
      };

      const res = (await runCorrect(ctx, {
        rule: 'Always confirm office location before recording.',
        fact_id: targetId,
        corrected_fact: 'Alice works in Chicago',
        provenance: 'correction',
      })) as { state: string; error?: { code?: string; message?: string } };
      expect(res.state).toBe('partial');
      expect(res.error?.code).toBe('invalid_params');
      expect(res.error?.message).toContain('target_superseded');
    });
  }, 60_000);
});
