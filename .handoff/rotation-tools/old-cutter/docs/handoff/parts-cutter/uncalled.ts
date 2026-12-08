// uncalled.ts: fill the UNCALLED allowlist and the SMOKES map of test/engine-surface-coverage.test.ts on a cut tree
// (Ember's ruling C(a): a PR that declares a BrainEngine member before any test calls it lists the member in UNCALLED
// with a seeded-PGLite smoke; the PR that adds the first real test removes both).
//
//   bun docs/handoff/parts-cutter/uncalled.ts <tree> [--smokes <dir>] [--check]
//
// UNCALLED is computed on <tree> by the same walk and regex as the test, so the shrink-only equality holds by
// construction. Each name takes its smoke body from <dir>/*.ts (default: uncalled-smokes/ next to this file), where
// an entry is the text between `// smoke: <name>` and `// end smoke: <name>`. A name with no smoke fails (exit 1);
// the tool never writes an UNCALLED row without its smoke. --check writes nothing and exits 1 if the file would change.
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

export const COVERAGE = 'test/engine-surface-coverage.test.ts';
const UNCALLED_RE = /const UNCALLED: readonly string\[\] = \[[^\]]*\];/;
const SMOKES_RE = /const SMOKES: Record<string, \(\) => Promise<void>> = \{[\s\S]*?\n?\};\n\ndescribe\('uncovered-method smokes/;

/** Interface methods with zero references in <tree>/test outside the coverage file (the test's own rule). */
export function unreferenced(tree: string, text?: string): string[] {
  const self = join(tree, COVERAGE);
  const src = text ?? readFileSync(self, 'utf8');
  const at = src.indexOf('const INTERFACE_METHODS: readonly string[] = [');
  if (at < 0) throw new Error(`${COVERAGE}: no INTERFACE_METHODS literal`);
  const lit = src.slice(at);
  const iface = [...lit.slice(0, lit.indexOf('\n];')).replace(/\/\/.*$/gm, '').matchAll(/'(\w+)'/g)].map((m) => m[1]);
  const files: string[] = [];
  (function walk(dir: string) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|mjs|js)$/.test(e.name) && p !== self) files.push(p);
    }
  })(join(tree, 'test'));
  const seen = new Set<string>();
  for (const f of files) for (const m of readFileSync(f, 'utf8').matchAll(/[.](\w+)(?:\s*!?\s*\(|\?\.\()|\b(\w+)\s*:/g)) seen.add(m[1] ?? m[2]!);
  return iface.filter((n) => !seen.has(n));
}

/** name -> smoke entry text (the object property, without the marker lines). */
export function readSmokes(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.ts')).sort()) {
    const t = readFileSync(join(dir, f), 'utf8');
    // `// smoke-format: verbatim` keeps each entry byte for byte (a trailing blank line inside the markers stays), so a
    // set taken as cutter input from a part session reproduces its file exactly; other files are trimmed.
    const verbatim = /^\/\/ smoke-format: verbatim$/m.test(t);
    for (const m of t.matchAll(/^\/\/ smoke: (\w+)\n([\s\S]*?)^\/\/ end smoke: (\w+)$/gm)) {
      if (m[1] !== m[3]) throw new Error(`${f}: smoke ${m[1]} closed as ${m[3]}`);
      if (out.has(m[1])) throw new Error(`${f}: smoke ${m[1]} defined twice`);
      out.set(m[1], verbatim ? m[2].replace(/\n$/, '') : m[2].replace(/\s+$/, ''));
    }
  }
  return out;
}

/** The coverage file text with UNCALLED and SMOKES filled for `names`. */
export function fill(text: string, names: string[], smokes: Map<string, string>, order?: 'reverse'): { text: string; missing: string[] } {
  const sorted = [...names].sort();
  const smokeOrder = order === 'reverse' ? [...sorted].reverse() : sorted;
  const missing = sorted.filter((n) => !smokes.has(n));
  if (!UNCALLED_RE.test(text) || !SMOKES_RE.test(text)) throw new Error(`${COVERAGE}: UNCALLED or SMOKES declaration not found`);
  const list = sorted.length ? `[\n${sorted.map((n) => `  '${n}',`).join('\n')}\n]` : '[]';
  const map = sorted.length ? `{\n${smokeOrder.filter((n) => smokes.has(n)).map((n) => smokes.get(n)).join('\n')}\n}` : '{}';
  const out = text
    .replace(UNCALLED_RE, () => `const UNCALLED: readonly string[] = ${list};`)
    .replace(SMOKES_RE, () => `const SMOKES: Record<string, () => Promise<void>> = ${map};\n\ndescribe('uncovered-method smokes`);
  return { text: out, missing };
}

/** Fill the tree's coverage file; returns the UNCALLED names. Throws when a smoke is missing. */
export function fillTree(tree: string, dir: string, check = false): { names: string[]; changed: boolean } {
  const f = join(tree, COVERAGE);
  if (!existsSync(f)) return { names: [], changed: false };
  const text = readFileSync(f, 'utf8');
  // compute on the file with UNCALLED/SMOKES emptied, so a rerun on a filled tree gives the same answer
  const names = unreferenced(tree, text);
  const { text: next, missing } = fill(text, names, readSmokes(dir));
  if (missing.length) throw new Error(`no smoke for ${missing.length} UNCALLED member(s): ${missing.join(' ')}`);
  const changed = next !== text;
  if (changed && !check) writeFileSync(f, next);
  return { names, changed };
}

if (import.meta.main) {
  const a = process.argv.slice(2);
  const tree = a.find((x, i) => !x.startsWith('--') && a[i - 1] !== '--smokes');
  const di = a.indexOf('--smokes');
  const dir = di >= 0 ? a[di + 1] : join(dirname(new URL(import.meta.url).pathname), 'uncalled-smokes');
  if (!tree) { console.error('usage: uncalled.ts <tree> [--smokes <dir>] [--check]'); process.exit(2); }
  try {
    const { names, changed } = fillTree(tree, dir, a.includes('--check'));
    console.log(`uncalled: ${names.length} member(s)${changed ? (a.includes('--check') ? ', file would change' : ', file written') : ', file unchanged'}`);
    if (a.includes('--check') && changed) process.exit(1);
  } catch (e) { console.error(`uncalled: ${(e as Error).message}`); process.exit(1); }
}
