import { RustEngine } from '/code/garrytan/gbrain-part9/src/core/rust-engine.ts';
const P = RustEngine.prototype as any;
for (const m of ['executeRaw', 'executeRawJsonb']) {
  const orig = P[m];
  if (typeof orig !== 'function') { console.error('[stack] no', m); continue; }
  P[m] = function (...a: unknown[]) { console.error(`[stack] ${m} ${String(a[0]).slice(0, 120).replace(/\s+/g, ' ')}\n${new Error().stack?.split('\n').slice(2, 9).join('\n')}`); return orig.apply(this, a); };
}
