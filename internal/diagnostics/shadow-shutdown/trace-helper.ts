/** LOCAL DIAGNOSTIC ONLY; env-gated observation, no protocol or deadline changes. */
import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
const dir = process.env.LOCAL_11227_TRACE_DIR;
const lines = new Map<string, Map<string, { n: number; w: number; q: number }>>();
const counts = new Map<string, number>();
let seq = 0;
export function diagCount(key: string, n = 1): void { if (dir) counts.set(key, (counts.get(key) ?? 0) + n); }
export function diagLine(key: string, line: string, w: number, q: number): void {
  if (!dir || w <= 0) return;
  const hash = createHash('sha256').update(line).digest('hex');
  let m = lines.get(key); if (!m) { m = new Map(); lines.set(key, m); }
  const row = m.get(hash) ?? { n: 0, w, q }; row.n++; m.set(hash, row);
}
export function diag(event: string, data: Record<string, unknown> = {}, snapshot = false): void {
  if (!dir) return;
  try { appendFileSync(join(dir, `${process.pid}.jsonl`), JSON.stringify({ v: 1, at: Date.now(), mono: performance.now(), pid: process.pid, ppid: process.ppid, seq: ++seq, event, ...data, ...(snapshot ? { counts: Object.fromEntries(counts), lines: Object.fromEntries([...lines].map(([k, m]) => [k, Object.fromEntries(m)])) } : {}) }) + '\n'); } catch { /* observation only */ }
}
if (dir) { diag('process_start', { role: process.env.GBRAIN_SHADOW_CHILD === '1' ? 'shadow_child' : process.argv.includes('serve') ? 'serve' : 'other', session: process.env.GBRAIN_SHADOW_SESSION ?? null }); process.on('exit', (code) => diag('process_exit', { code }, true)); }
