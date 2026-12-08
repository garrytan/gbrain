// ukeys2.ts <G> <M> <path...>: the keys of the units that differ between G's and master's text of a .ts file, the keys a
// hub map holds (same rule as work-C/rb.ts): G = unit only in G, C = unit changed, M = unit only in master, S = container shell
// that only G has. Output: JSON {path: [[kind, key], ...]}. Read-only.
import { unitsOf, collapseSet, norm } from '/var/tmp/trunk2/r5/cutter/units.ts';
const [sha, msha, ...paths] = process.argv.slice(2);
const show = (s: string, p: string) => { const r = Bun.spawnSync(['git', '-C', '/var/tmp/trunk2/ms8', 'show', `${s}:${p}`], { stdout: 'pipe', stderr: 'pipe' }); return r.exitCode === 0 ? r.stdout.toString() : ''; };
const out: Record<string, [string, string][]> = {};
for (const p of paths) {
  const g = show(sha, p), m = show(msha, p);
  const c = collapseSet(p, g, m); const gu = unitsOf(p, g, c), mu = unitsOf(p, m, c);
  const keys: [string, string][] = [];
  for (const [k, u] of gu.units) { const x = mu.units.get(k); if (!x) keys.push(['G', k]); else if (norm(x.node.getText()) !== norm(u.node.getText())) keys.push(['C', k]); }
  for (const k of mu.units.keys()) if (!gu.units.has(k) && !gu.containers.has(k)) keys.push(['M', k]);
  for (const k of gu.containers.keys()) if (k && !mu.containers.has(k) && !mu.units.has(k)) keys.push(['S', k + ' / #shell']);
  out[p] = keys;
}
console.log(JSON.stringify(out));
