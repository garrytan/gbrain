/**
 * #7358 / GST-5063 / GST-5538: check which WeakRefs full GC frees from a fresh
 * timer callback once the caller's async frames have returned.
 *
 * JSC scans the machine stack conservatively and its concurrent DFG/FTL compiler
 * (`JITWorkList`) can transiently root values under `RootMarkReason::JITWorkList`
 * while a background plan compiles or waits in `m_readyPlans`. `Bun.gc(true)`
 * does not finalize ready `JITWorkList` plans on its own, and neither does an
 * idle `setTimeout` + `Bun.gc(true)` loop (nor an already-FTL-compiled loop):
 * a ready plan can keep its captured value profile pinned indefinitely until an
 * uncompiled function crosses JSC's tier-up threshold (`operationOptimize` ->
 * `JITWorklist::poll(vm)`).
 *
 * Each entry in `JIT_WORKLIST_POLLERS` is a distinct syntactic function literal
 * with its own `UnlinkedFunctionExecutable`. On retries after an uncollected
 * initial pass, calling one poller runs pure local integer arithmetic to trigger
 * `JITWorklist::poll(vm)` without touching any external references, timers,
 * closures, or streams — anything JS genuinely reaches stays pinned across every
 * round.
 */
const JIT_WORKLIST_POLLERS: ReadonlyArray<(n: number) => number> = [
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 1)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 2)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 3)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 4)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 5)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 6)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 7)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 8)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 9)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 10)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 11)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 12)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 13)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 14)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 15)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 16)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 17)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 18)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 19)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 20)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 21)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 22)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 23)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 24)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 25)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 26)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 27)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 28)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 29)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 30)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 31)) | 0; return s; },
  (n) => { let s = 0; for (let i = 0; i < n; i++) s = (s + (i ^ 32)) | 0; return s; },
];

let pollCursor = 0;
let pollSink = 0;

/**
 * Trigger a fresh JSC tier-up (`operationOptimize` -> `JITWorklist::poll(vm)`) so
 * ready background JIT plans finalize before the next GC. Pass 1 crosses
 * LLInt->Baseline->DFG (2,000 iters); pass 2 crosses DFG->FTL (25,000 iters).
 */
export function pollJitWorklist(): number {
  const count = JIT_WORKLIST_POLLERS.length;
  const idx = pollCursor++;
  const fn = JIT_WORKLIST_POLLERS[idx % count]!;
  const iters = idx < count ? 2_000 : 25_000;
  pollSink ^= fn(iters);
  if (pollSink === 0x7fffffff) pollSink = 0;
  return pollSink;
}

/**
 * Check which of `refs` full collection frees from a fresh timer callback within
 * `maxElapsedMs` (default 4,000ms, still under the 5s exited-stdout idle timer).
 * A loaded machine can spend a whole GC/JIT pass longer than the old 1.5s budget,
 * so the loop keeps a fixed maximum of passes and only stops early on a deadline
 * that leaves the result of a finished pass intact (never discarding a collection
 * that happened just as the clock ran out).
 */
export async function collected(refs: ReadonlyArray<WeakRef<object>>, maxElapsedMs = 4_000): Promise<boolean[]> {
  const deadline = performance.now() + maxElapsedMs;
  const pass = (pollJit: boolean) => new Promise<boolean[]>(resolve => setTimeout(() => {
    if (pollJit) pollJitWorklist();
    Bun.gc(true);
    resolve(refs.map(ref => ref.deref() === undefined));
  }, 0));
  let result = await pass(false);
  for (let i = 0; i < 24 && result.some(ok => !ok) && performance.now() < deadline; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
    result = await pass(i % 2 === 0 || i === 23);
  }
  return result;
}
