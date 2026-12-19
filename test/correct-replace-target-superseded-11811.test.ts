/**
 * A correction whose fact step names a fact that another write already replaced finishes on resume: the fact is
 * reported as already handled instead of stopping at target_superseded forever.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { __correctFaults, localRulesCtx, runCorrect } from '../src/core/rules/correct.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: BrainEngine;
let home: string;
let release: (() => void) | undefined;
let envDone: Promise<void> | undefined;
const local = (op: string, params: Record<string, unknown>) => handleToolCall(engine, op, params) as Promise<any>;
const noTty: TerminalProbe = { env: {}, stdinIsTTY: false, stderrIsTTY: false };

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-superseded-11811-'));
  await new Promise<void>(entered => {
    envDone = withEnv({ GBRAIN_HOME: home }, () => new Promise<void>(done => { release = done; entered(); }));
  });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => {
  __correctFaults.before = undefined;
  await engine?.disconnect();
  release?.();
  await envDone;
  rmSync(home, { recursive: true, force: true });
});

describe('a correction whose replace target was superseded', () => {
  test('resume finishes with the fact reported as already handled', async () => {
    const old = await local('remember', { fact: 'Alice Example owns a kayak.', entity: 'people/alice-example', provenance: 'test seed', request_id: 'seed-1' });
    __correctFaults.before = s => { if (s === 'fact') throw new Error('killed'); };
    let first: any;
    try {
      first = await runCorrect(localRulesCtx(engine), { rule: 'Alice Example owns no kayak.', fact_id: String(old.id), corrected_fact: 'Alice Example owns no kayak.', entity: 'people/alice-example', request_id: 'prop-1' }, { probe: noTty });
    } finally { __correctFaults.before = undefined; }
    expect(first).toMatchObject({ state: 'partial', step: 'fact' });
    await local('remember', { fact: 'Alice Example owns a canoe.', entity: 'people/alice-example', provenance: 'test', replaces: String(old.id), request_id: 'other-1' });
    const resumed = await runCorrect(localRulesCtx(engine), { receipt_id: first.receipt_id, resume: true }).catch((e: unknown) => e) as any;
    expect({ state: resumed.state, fact: resumed.effect?.fact }).toEqual({ state: 'committed', fact: 'already_withdrawn' });
  });
});
