/**
 * PGlite runs a statement in WASM on the main thread and settles its promise in
 * a microtask, so a run of awaited statements never returns to the event loop:
 * no socket or stdin reads, no timers, no other request until the run ends. In
 * `gbrain serve` that makes one client's search stall every other client and
 * /health. Engines marked with `sharePgliteEventLoop` give the loop a turn
 * between statements once it has been held for TURN_AFTER_MS.
 *
 * Only serve opts in: in a CLI process there is no second caller, and timers
 * raced against engine work (doctor's check budgets) would start firing.
 */
import type { BrainEngine } from './engine.ts';
import { ENGINE_ROOT } from './engine-root.ts';
import { unwrapReadOnlyEngine } from './read-only-state.ts';

const TURN_AFTER_MS = 25;

interface TurnState {
  /** When the first statement since the loop last ran was admitted. Cleared by a timer, so by the loop itself. */
  heldSince?: number;
}
/** Present on the root engine of every engine serve runs. Only a PGLite engine's statement cache ever asks. */
const TURNS = Symbol('pgliteEventLoopTurns');

function state(engine: object, create: boolean): TurnState | undefined {
  const root = (engine as { [ENGINE_ROOT]?: object })[ENGINE_ROOT] ?? engine;
  const holder = root as { [TURNS]?: TurnState };
  return create ? (holder[TURNS] ??= {}) : holder[TURNS];
}

export function sharePgliteEventLoop(engine: BrainEngine): void {
  state(unwrapReadOnlyEngine(engine), true);
}

/**
 * Called holding PGlite's transaction mutex, before the statement runs. Returns
 * a promise to wait on when the loop is due a turn, else null. The mutex stays
 * held across the wait, so queued statements keep their order. Never a turn
 * while a transaction is open: a caller that sent its own BEGIN does not hold
 * the mutex between statements, and a request admitted by the turn would run
 * inside its transaction.
 */
export function eventLoopTurn(owner: object | undefined, db: { isInTransaction(): boolean }): Promise<void> | null {
  const turns = owner && state(owner, false);
  if (!turns || db.isInTransaction()) return null;
  if (turns.heldSince === undefined) {
    turns.heldSince = performance.now();
    setTimeout(() => { turns.heldSince = undefined; }, 0);
    return null;
  }
  if (performance.now() - turns.heldSince < TURN_AFTER_MS) return null;
  return new Promise(resolve => setTimeout(resolve, 0));
}
