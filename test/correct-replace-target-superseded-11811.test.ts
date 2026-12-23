import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { CONFIRM_CODE_LENGTH, type TerminalProbe } from '../src/core/policy/authority.ts';
import { __correctFaults, approveRule, localRulesCtx, runCorrect } from '../src/core/rules/correct.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let homeDir: string;

function makeRemoteCtx() {
  return {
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
}

async function ruleStatus(ruleId: string): Promise<string | undefined> {
  const snap = await engine.readPageSnapshot(`rules/${ruleId}`, { sourceId: 'default' });
  return snap?.page.frontmatter?.status as string | undefined;
}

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

afterEach(() => {
  __correctFaults.before = undefined;
  __correctFaults.after = undefined;
});

afterAll(async () => {
  __correctFaults.before = undefined;
  __correctFaults.after = undefined;
  await engine.disconnect();
  rmSync(homeDir, { recursive: true, force: true });
});

describe('#11811: replace target superseded transitions conflicted without silent drop or authz escalation', () => {
  test('resuming a paused replace correction after external supersession ends conflicted with retire next', async () => {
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
      let first: { receipt_id: string; rule_id: string; state: string };
      try {
        first = (await runCorrect(ctx, {
          rule: 'Always verify current city before recording residence.',
          fact_id: targetId,
          corrected_fact: 'Alice lives in Seattle',
          provenance: 'correction',
        })) as { receipt_id: string; rule_id: string; state: string };
      } finally {
        __correctFaults.before = undefined;
      }
      expect(first.state).toBe('partial');

      const competing = (await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice lives in Denver',
        replaces: targetId,
        provenance: 'other-write',
      })) as { id: number | string };

      const resumed = (await runCorrect(ctx, { receipt_id: first.receipt_id, resume: true })) as {
        state: string;
        error?: { code?: string; message?: string };
        next?: { argv?: string[]; why?: string };
      };
      expect(resumed.state).toBe('conflicted');
      expect(resumed.error?.code).toBe('target_superseded');
      expect(resumed.error?.message).toContain(String(competing.id));
      expect(resumed.next?.argv).toEqual(['gbrain', 'rules', 'retire', first.rule_id]);
      expect(await ruleStatus(first.rule_id)).toBe('proposed');

      // A second resume stays terminal conflicted and never drops corrected_fact to activate the rule
      const again = (await runCorrect(ctx, { receipt_id: first.receipt_id, resume: true })) as { state: string };
      expect(again.state).toBe('conflicted');
      expect(await ruleStatus(first.rule_id)).toBe('proposed');
    });
  }, 60_000);

  test('concurrent external supersession during first fact execution ends conflicted and resume never activates it', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const remembered = (await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice works in Austin',
        provenance: 'note',
      })) as { id: number | string };
      const targetId = String(remembered.id);
      const ctx = localRulesCtx(engine, 'default');

      let competingId = '';
      __correctFaults.before = async (step) => {
        if (step === 'fact') {
          __correctFaults.before = undefined;
          const competing = (await handleToolCall(engine, 'remember', {
            entity: 'people/alice-example',
            fact: 'Alice works in Boston',
            replaces: targetId,
            provenance: 'other-write',
          })) as { id: number | string };
          competingId = String(competing.id);
        }
      };

      let res: { receipt_id: string; rule_id: string; state: string; error?: { code?: string; message?: string }; next?: { argv?: string[] } };
      try {
        res = (await runCorrect(ctx, {
          rule: 'Always confirm office location before recording.',
          fact_id: targetId,
          corrected_fact: 'Alice works in Chicago',
          provenance: 'correction',
        })) as typeof res;
      } finally {
        __correctFaults.before = undefined;
      }
      expect(res.state).toBe('conflicted');
      expect(res.error?.code).toBe('target_superseded');
      expect(res.error?.message).toContain(competingId);
      expect(res.next?.argv).toEqual(['gbrain', 'rules', 'retire', res.rule_id]);
      expect(await ruleStatus(res.rule_id)).toBe('proposed');

      const resumed = (await runCorrect(ctx, { receipt_id: res.receipt_id, resume: true })) as { state: string };
      expect(resumed.state).toBe('conflicted');
      expect(await ruleStatus(res.rule_id)).toBe('proposed');
    });
  }, 60_000);

  test('approveRule refuses before prompting when an external writer already superseded the replace target', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const remembered = (await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice is CTO',
        provenance: 'note',
      })) as { id: number | string };
      const targetId = String(remembered.id);
      const remoteCtx = makeRemoteCtx();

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
      })).rejects.toThrow(new RegExp(`target_superseded.*#${competing.id}`));
      expect(prompted).toBe(false);
    });
  }, 60_000);

  test('member read-only status poll cannot escalate or activate rule when target is superseded during approveRule prompt', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const remembered = (await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice leads Platform',
        provenance: 'note',
      })) as { id: number | string };
      const targetId = String(remembered.id);
      const remoteCtx = makeRemoteCtx();

      const proposed = (await runCorrect(remoteCtx as never, {
        rule: 'Always verify team name before recording ownership.',
        fact_id: targetId,
        corrected_fact: 'Alice leads Core Infrastructure',
        provenance: 'correction',
      })) as { receipt_id: string; rule_id: string; state: string };
      expect(proposed.state).toBe('proposed');

      const snap = await engine.readPageSnapshot(`rules/${proposed.rule_id}`, { sourceId: 'default' });
      let competingId = '';
      const probe: TerminalProbe = {
        env: {},
        stdinIsTTY: true,
        stderrIsTTY: true,
        readAnswer: async (prompt) => {
          const competing = (await handleToolCall(engine, 'remember', {
            entity: 'people/alice-example',
            fact: 'Alice leads Security',
            replaces: targetId,
            provenance: 'other-write',
          })) as { id: number | string };
          competingId = String(competing.id);
          return /Type ([0-9a-f]+) /.exec(prompt)![1]!.slice(0, CONFIRM_CODE_LENGTH);
        },
      };
      await expect(approveRule(engine, `${proposed.rule_id}@${snap!.revision}`, {
        sourceId: 'default',
        probe,
      })).rejects.toThrow(/target_superseded/);
      expect(competingId).not.toBe('');

      // Unprivileged member read-only status poll must NOT commit or confirm the rule
      const polled = (await runCorrect(remoteCtx as never, { receipt_id: proposed.receipt_id })) as {
        state: string;
        confirmed?: boolean;
      };
      expect(polled.state).not.toBe('committed');
      expect(polled.confirmed).toBe(false);
      expect(await ruleStatus(proposed.rule_id)).toBe('proposed');
    });
  }, 60_000);

  test('member read-only status poll cannot escalate when target is superseded after saveApproval inside advance', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const remembered = (await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice reports to Bob',
        provenance: 'note',
      })) as { id: number | string };
      const targetId = String(remembered.id);
      const remoteCtx = makeRemoteCtx();

      const proposed = (await runCorrect(remoteCtx as never, {
        rule: 'Always check manager before recording reporting lines.',
        fact_id: targetId,
        corrected_fact: 'Alice reports to Carol',
        provenance: 'correction',
      })) as { receipt_id: string; rule_id: string; state: string };
      expect(proposed.state).toBe('proposed');

      __correctFaults.before = async (step) => {
        if (step === 'fact') {
          __correctFaults.before = undefined;
          await handleToolCall(engine, 'remember', {
            entity: 'people/alice-example',
            fact: 'Alice reports to Dave',
            replaces: targetId,
            provenance: 'other-write',
          });
        }
      };
      const snap = await engine.readPageSnapshot(`rules/${proposed.rule_id}`, { sourceId: 'default' });
      let approved: { approved: boolean; receipt?: { state?: string; error?: { code?: string }; next?: { argv?: string[] } } };
      try {
        approved = (await approveRule(engine, `${proposed.rule_id}@${snap!.revision}`, {
          sourceId: 'default',
          proof: (digest) => ({ method: 'terminal', digest, at: new Date().toISOString(), by: 'owner' }),
        })) as typeof approved;
      } finally {
        __correctFaults.before = undefined;
      }
      expect(approved.approved).toBe(false);
      expect(approved.receipt?.state).toBe('conflicted');
      expect(approved.receipt?.error?.code).toBe('target_superseded');
      expect(approved.receipt?.next?.argv).toEqual(['gbrain', 'rules', 'retire', proposed.rule_id]);
      expect(await engine.getConfig(`correct.approval.${proposed.receipt_id}`)).toBeNull();

      // Unprivileged member read-only status poll must stay conflicted and never confirm/activate
      const polled = (await runCorrect(remoteCtx as never, { receipt_id: proposed.receipt_id })) as {
        state: string;
        confirmed?: boolean;
      };
      expect(polled.state).toBe('conflicted');
      expect(polled.confirmed).toBe(false);
      expect(await ruleStatus(proposed.rule_id)).toBe('proposed');
    });
  }, 60_000);

  test('own committed replacement still recovers via approveRule even if fact_id was not saved before crash', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, async () => {
      const remembered = (await handleToolCall(engine, 'remember', {
        entity: 'people/alice-example',
        fact: 'Alice uses Vim',
        provenance: 'note',
      })) as { id: number | string };
      const targetId = String(remembered.id);
      const ctx = localRulesCtx(engine, 'default');

      __correctFaults.after = (step) => {
        if (step === 'fact') throw new Error('simulated crash after fact commit');
      };
      let first: { receipt_id: string; rule_id: string; revision: string; state: string };
      try {
        first = (await runCorrect(ctx, {
          rule: 'Always check editor preference before recording tooling.',
          fact_id: targetId,
          corrected_fact: 'Alice uses Neovim',
          provenance: 'correction',
        })) as typeof first;
      } finally {
        __correctFaults.after = undefined;
      }
      expect(first.state).toBe('partial');

      // Simulate crash before receipt recorded steps.fact.fact_id
      const key = `correct.receipt.${first.receipt_id}`;
      const stored = JSON.parse((await engine.getConfig(key))!);
      delete stored.steps.fact.fact_id;
      await engine.setConfig(key, JSON.stringify(stored));

      const ok = (await approveRule(engine, `${first.rule_id}@${first.revision}`, {
        sourceId: 'default',
        proof: (digest) => ({ method: 'terminal', digest, at: new Date().toISOString(), by: 'owner' }),
      })) as { approved: boolean; confirmed?: boolean; receipt?: { effect?: { new_fact_id?: string } } };
      expect(ok.approved).toBe(true);
      expect(ok.confirmed).toBe(true);
      expect(ok.receipt?.effect?.new_fact_id).toBeDefined();
      expect(await ruleStatus(first.rule_id)).toBe('active');
    });
  }, 60_000);
});
