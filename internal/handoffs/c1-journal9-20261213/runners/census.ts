// Scratch preload (not committed): on a PGLite brain, log every executeRaw statement with its first src frames to $CENSUS_LOG.
import { plugin } from 'bun';
import { readFileSync } from 'node:fs';
plugin({ name: 'probe-census', setup(build) {
  build.onLoad({ filter: /src\/core\/pglite-engine\.ts$/ }, args => {
    const src = readFileSync(args.path, 'utf8').replace(
      "  ): Promise<T[]> {\n    // v0.41.18.0 (A20, codex #7)",
      "  ): Promise<T[]> {\n    if (process.env.CENSUS_LOG) require('node:fs').appendFileSync(process.env.CENSUS_LOG, JSON.stringify({ sql: String(sql).replace(/\\s+/g, ' ').slice(0, 160), stack: (new Error().stack ?? '').split('\\n').filter((l: string) => l.includes('/src/') && !l.includes('pglite-engine') ).slice(0, 16).map((l: string) => l.replace(/.*wt-c1-journal\\//, '').replace(/\\)$/, '')) }) + '\\n');\n    // v0.41.18.0 (A20, codex #7)");
    if (src === readFileSync(args.path, 'utf8')) throw new Error('census patch did not apply');
    const wrap = `
if (process.env.CENSUS_MEMBERS_LOG) {
  const proto = PGLiteEngine.prototype as any;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (!d || typeof d.value !== 'function' || name === 'constructor') continue;
    const orig = d.value;
    proto[name] = function (...a: unknown[]) {
      const st = (new Error().stack ?? '').split('\\n').filter((l: string) => l.includes('/src/') && !l.includes('pglite-engine')).slice(0, 16).map((l: string) => l.replace(/.*wt-c1-journal\\//, '').replace(/\\)$/, ''));
      require('node:fs').appendFileSync(process.env.CENSUS_MEMBERS_LOG!, JSON.stringify({ m: name, stack: st }) + '\\n');
      return orig.apply(this, a);
    };
  }
}
`;
    return { contents: src + wrap, loader: 'ts' };
  });
} });
