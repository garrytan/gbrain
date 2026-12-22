/**
 * HARNESS-287038 Phase A (CF-8) — setsid/SIGKILL file-backed PGLite crash recovery.
 *
 * Dedicated serial test verifying that killing a PGLite writer process group mid-flight
 * (between action_claim_execute and local ack) preserves task, correction_seq, and
 * claiming intent on disk, blocks duplicate sends (NC-4), and reconciles via Cut C.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../../src/core/pglite-engine.ts';
import {
  ContinuityError,
  claimActionExecute,
  confirmAction,
  getTaskContext,
} from '../../../src/core/continuity/index.ts';

describe('HARNESS-287038 Phase A CF-8 setsid/SIGKILL PGLite crash recovery', () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const dir of tempDirs) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  test('preserves claiming intent across setsid/SIGKILL and blocks duplicate send until Cut C reconciliation', async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'gbrain-sigkill-pglite-'));
    tempDirs.push(dbDir);

    const script = `
      import { PGLiteEngine } from './src/core/pglite-engine.ts';
      import { createTask, correctTask, proposeAction, approveAction, claimActionExecute } from './src/core/continuity/index.ts';
      const pglite = new PGLiteEngine();
      await pglite.connect({ database_path: process.env.CRASH_DB_DIR! });
      await pglite.initSchema();
      const ownerCtx = { remote: false, ownerId: 'owner-crash', sourceId: 'default' };
      await createTask(pglite, ownerCtx, { task_id: 'tsk_crash_1', source_id: 'default', title: 'SIGKILL durability' });
      await correctTask(pglite, ownerCtx, {
        task_id: 'tsk_crash_1',
        summary: 'Send only to internal-review@acme-example.com with $2.4M',
        patch: { allowed_audiences: ['internal-review@acme-example.com'], required_facts: ['$2.4M'] },
      });
      const p = await proposeAction(pglite, { remote: true, ownerId: 'owner-crash', sourceId: 'default' }, {
        task_id: 'tsk_crash_1',
        op_id: 'op_crash_1',
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['internal-review@acme-example.com'],
        payload: { body: '$2.4M durable' },
      });
      await approveAction(pglite, ownerCtx, { task_id: 'tsk_crash_1', intent_id: p.intent.intent_id, approved_by: 'owner-crash' });
      await claimActionExecute(pglite, ownerCtx, { task_id: 'tsk_crash_1', intent_id: p.intent.intent_id, harness_id: 'openclaw' });
      process.stdout.write('READY_FOR_SIGKILL:' + p.intent.intent_id + String.fromCharCode(10));
      await new Promise((r) => setTimeout(r, 30_000));
    `;

    const child = spawn(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      detached: true,
      env: { ...process.env, CRASH_DB_DIR: dbDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const intentId = await new Promise<string>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* ignore */ }
        reject(new Error(`Timed out waiting for READY_FOR_SIGKILL. stderr=${stderr}`));
      }, 30_000);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
        const m = /READY_FOR_SIGKILL:([^\n]+)/.exec(stdout);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!.trim());
        }
      });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Child exited early (${code}): ${stderr}`));
      });
    });

    process.kill(-child.pid!, 'SIGKILL');
    await new Promise<void>((resolve) => child.on('exit', () => resolve()));

    const recovered = new PGLiteEngine();
    await recovered.connect({ database_path: dbDir });
    try {
      await recovered.initSchema();
      const ownerCtx = { remote: false, ownerId: 'owner-crash', sourceId: 'default' };
      const ctxAfter = await getTaskContext(recovered, ownerCtx, { task_id: 'tsk_crash_1' });
      expect(ctxAfter.authorized).toBe(true);
      if (ctxAfter.authorized) {
        expect(ctxAfter.task.correction_seq).toBe(1);
        const intent = ctxAfter.intents.find((i) => i.intent_id === intentId)!;
        expect(intent.state).toBe('claiming');
      }

      try {
        await claimActionExecute(recovered, ownerCtx, {
          task_id: 'tsk_crash_1',
          intent_id: intentId,
          harness_id: 'claude-code',
        });
        throw new Error('Expected DUPLICATE_SEND_BLOCKED');
      } catch (err) {
        expect(err).toBeInstanceOf(ContinuityError);
        const ce = err as ContinuityError;
        expect(ce.code).toBe('DUPLICATE_SEND_BLOCKED');
        expect(ce.status).toBe(409);
        expect(ce.invariant).toBe('NC-4');
      }

      await confirmAction(recovered, ownerCtx, {
        task_id: 'tsk_crash_1',
        intent_id: intentId,
        outcome: 'uncertain_reconciling',
      });
      const settled = await confirmAction(recovered, ownerCtx, {
        task_id: 'tsk_crash_1',
        intent_id: intentId,
        outcome: 'confirmed',
        reconciliation_probe: { matched: true },
      });
      expect(settled.intent.state).toBe('confirmed');
    } finally {
      await recovered.disconnect();
    }
  }, 60_000);
});
