/**
 * The final verification's error text (src/core/engine-swap/verify.ts).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the words a non-managed `gbrain engine swap` prints when the final
 * reconcile fails: the reconciler's error is `code: message`, and the first reconcile reports only the part before the
 * colon (the message may carry a path or a value). (2) Fails when the first reconcile's full error text reaches the
 * refusal, text or `--json`. (3) The confirming reconcile's text has its own line in the same function. (4) No seam: a
 * real PGLite primary, a real reconciler, and an rpc that answers the seed plan and fails every later call.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { openReadSource, type ReadSource } from '../src/shadow/read-pool.ts';
import { swapRefusal } from '../src/core/engine-swap/refusals.ts';
import { SwapVerifyError, verifyEngines, type Rpc } from '../src/core/engine-swap/verify.ts';

let engine: PGLiteEngine;
let reads: ReadSource;
let dir: string;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  reads = openReadSource(engine);
  dir = mkdtempSync(join(tmpdir(), 'gbrain-verify-text-'));
}, 120_000);
afterAll(async () => { await reads?.close(); await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); });

const SECRET = '/home/someone/private/path/value-12345';
// Every table the fresh schema holds rows in is named as carried, so the gap recount finds nothing and the reconcile is reached.
const CARRIED = ['config', 'git_canonical_brain', 'op_checkpoints', 'page_generation_clock', 'persistence_brain', 'shared_skill_state', 'sources', 'trust_policy_state'].map(t => [t, 'pages'] as [string, string]);
const rpc: Rpc = async <T>(method: string): Promise<T> => {
  if (method === 'seedPlan') return { relations: [], carried: CARRIED, not_copied: [], gap_columns: [] } as unknown as T;
  throw Object.assign(new Error(`the store said no at ${SECRET}`), { code: 'store_down' });
};

describe('the final reconcile failure text', () => {
  test('names only the part of the reconciler error before the colon, in the message and in both renderings', async () => {
    const e = await verifyEngines({ primary: engine, reads, rpc, dir }).catch(x => x);
    expect(e).toBeInstanceOf(SwapVerifyError);
    expect((e as SwapVerifyError).reason).toBe('verification_incomplete');
    expect((e as SwapVerifyError).message).toBe('the final reconcile failed (repair)');
    const refusal = swapRefusal('verification_incomplete', `the final verification stopped: ${(e as Error).message}.`, 'x');
    for (const json of [false, true]) {
      const r = renderCliError(refusal, { json, command: 'engine swap', tty: false });
      const text = r.stdout ?? r.stderr ?? '';
      expect(text).toContain('the final reconcile failed (repair)');
      expect(text).not.toContain(SECRET);
    }
  }, 120_000);
});
