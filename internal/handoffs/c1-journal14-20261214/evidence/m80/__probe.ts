import { appendFileSync } from 'node:fs';
export function probe(tag: string, data: Record<string, unknown> = {}): void {
  const p = process.env.GBRAIN_PROBE_LOG; if (!p) return;
  const stack = (new Error().stack ?? '').split('\n').slice(2, 7).map(s => s.trim().replace(/^at /, '').replace(/\(.*\/src\//, '(src/')).join(' <- ');
  appendFileSync(p, JSON.stringify({ tag, pid: process.pid, ...data, stack }) + '\n');
}
