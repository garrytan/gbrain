/**
 * A root hold that has opened is never handed to a later statement of its own call (outside-voice p15 finding 3).
 * 1. Protects: with shadow write sampling on, a statement that a sampled write's call sends after that write's hold opened (an async continuation that
 *    still carries the hold) goes out in call order: behind a newer sampled write whose hold is still closed, which it overtakes as any other caller does.
 * 2. Regression it catches: `rootHoldOf` returned the opened, idle hold to the continuation, so its statement went to the database at once and the newer
 *    write, called first, was saved last (red before the fix: saved 'b', the newer hold was not overtaken).
 * 3. Existing coverage: test/e2e/shadow-root-overtake.test.ts drives another caller's statement and two sampled writes; neither sends a statement from a
 *    call whose hold has already opened.
 * 4. No production seam: the real holdFacade, rootHold, registerRootHold and closeHold on a real PGLite engine; the two "sampled writes" are their
 *    holds as write-capture.ts atRoot sets them up (close, register, run the call inside rootHold, open).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { closeHold, holdFacade, newHold, registerRootHold, rootHold, rootHoldOf } from '../src/shadow/statement-hold.ts';

let raw: PGLiteEngine;
beforeAll(async () => { raw = new PGLiteEngine(); await raw.connect({}); await raw.executeRaw('CREATE TABLE hold_order (v text)'); await raw.executeRaw("INSERT INTO hold_order VALUES ('start')"); }, 60_000);
afterAll(async () => { await raw.disconnect(); });

describe('a root hold that has opened', () => {
  test('is not handed to a later statement of its call: that statement is sent behind a newer closed hold, in call order', async () => {
    const facade = holdFacade(raw, rootHoldOf(raw), true);
    const saved = async () => (await raw.executeRaw<{ v: string }>('SELECT v FROM hold_order'))[0]!.v;

    // Sampled write A: its call leaves a statement for later (an async continuation that keeps A's hold in its context), then A's hold opens.
    const holdA = newHold(); const closeA = closeHold(holdA);
    const settledA = registerRootHold(raw, holdA, () => { settledA(); closeA(); });
    let fire!: () => void; const gate = new Promise<void>((resolve) => { fire = resolve; });
    let late!: Promise<unknown>;
    rootHold.run({ engine: raw, hold: holdA }, () => { late = gate.then(() => facade.executeRaw("UPDATE hold_order SET v = 'a'")); });
    settledA(); closeA();

    // Sampled write B, called next: its hold is closed while its preimage is read, so its statement is queued.
    const holdB = newHold(); const closeB = closeHold(holdB);
    let overtaken = false;
    const settledB = registerRootHold(raw, holdB, () => { overtaken = true; settledB(); closeB(); });
    const b = rootHold.run({ engine: raw, hold: holdB }, () => facade.executeRaw("UPDATE hold_order SET v = 'b'"));

    // A's late statement comes after B's call: it overtakes B's hold, so B's statement goes first and A's is saved last.
    fire();
    await late;
    settledB(); closeB(); // B's preimage read ends (it does nothing when B was overtaken)
    await b;
    expect({ saved: await saved(), overtaken }).toEqual({ saved: 'a', overtaken: true });
  }, 30_000);
});
