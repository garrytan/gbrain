/**
 * Read-only audit for the BrainEngine surface coverage gate.
 *
 * Usage:
 *   bun /code/.generated_artifacts/parts89-surface-audit.ts \
 *     --repo /code/garrytan/gbrain-part8-cut6 \
 *     --manifest /code/.plans/rust-cut-plan-source.json \
 *     --output /var/tmp/surface-audit.json
 *
 * It uses the gate's evidence model exactly: direct `.name(` / `.name!(` /
 * `.name?.(` references and `name:` test-double properties, plus methods
 * declared in parityTest(..., { methods }). It does not treat DOMAIN_OF or
 * any other name-only catalog as test evidence.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

type Owner = string;
type Row = {
  method: string;
  owning_slice: string;
  owning_part: string;
  manifest_owner: Owner;
  status: string;
  manifest_unit: string;
  candidate_owners: string;
};

function argument(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

async function main(): Promise<void> {
  const repo = resolve(argument('--repo') ?? process.cwd());
  const manifestPath = resolve(argument('--manifest') ?? '/code/.plans/rust-cut-plan-source.json');
  const output = argument('--output');
  if (process.argv.includes('--help')) {
    console.log('usage: bun parts89-surface-audit.ts --repo <repo> --manifest <manifest.json> [--output <json>]');
    process.exit(0);
  }

  const coverage = await import(pathToFileURL(join(repo, 'test/engine-parity/coverage.ts')).href);
  const interfaceMethods = new Set<string>(coverage.interfaceMethods());
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const expected = new Set<string>();
  function expectedMethods(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      // Engine contract interfaces only: data-record interfaces and private class
      // helpers are not BrainEngine methods. Never infer methods from
      // arbitrary text, file names, import names, or a name-only test catalog.
      const match = /^interface:(?:BrainEngine|\w+Members) \/ (\w+)$/.exec(key);
      if (match && typeof child === 'string') expected.add(match[1]!);
      else expectedMethods(child);
    }
  }
  expectedMethods(manifest.hubs);
  expectedMethods(manifest.overrides);
  const methods = new Set<string>([...interfaceMethods, ...expected]);
  const absent = new Set([...expected].filter(method => !interfaceMethods.has(method)));
  const parity = new Set<string>(coverage.parityDeclarations().flatMap((declaration: { methods: string[] }) => declaration.methods));
  const surfaceTest = join(repo, 'test/engine-surface-coverage.test.ts');
  const testRoot = join(repo, 'test');
  const files: string[] = [];
  function walk(dir: string): void {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const stat = statSync(path);
      if (stat.isDirectory()) {
        if (!entry.startsWith('.') && entry !== 'node_modules') walk(path);
      } else if (/\.(ts|tsx|mjs|js)$/.test(entry) && path !== surfaceTest) {
        files.push(path);
      }
    }
  }
  walk(testRoot);

  // This is intentionally the same expression used by engine-surface-coverage.test.ts.
  const direct = new Set<string>();
  const references = new Map<string, Set<string>>();
  function record(method: string, file: string): void {
    if (!methods.has(method)) return;
    direct.add(method);
    const seen = references.get(method) ?? new Set<string>();
    seen.add(relative(repo, file));
    references.set(method, seen);
  }
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/[.](\w+)(?:\s*!?\s*\(|\?\.\()|\b(\w+)\s*:/g)) record(match[1] ?? match[2]!, file);
  }
  for (const method of parity) direct.add(method);
  const uncovered = [...methods].filter(method => absent.has(method) || !direct.has(method));

  const entries: Array<{ unit: string; owner: string }> = [];
  function flatten(prefix: string, value: unknown): void {
    if (typeof value === 'string') entries.push({ unit: prefix, owner: value });
    else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        flatten(prefix ? `${prefix} :: ${key}` : key, child);
      }
    }
  }
  for (const section of ['files', 'hubs', 'overrides']) {
    const value = manifest[section];
    if (value !== undefined) flatten('', value);
  }

  // User-directed ownership ruling, intentionally explicit instead of pretending
  // it came from a missing manifest unit.
  const rulings: Record<string, { owner: string; reason: string }> = {
    listActivationSuppressedPageIds: { owner: '6', reason: 'Ember caller-confirmed ownership ruling; manifest has no method unit.' },
    listFlaggedPages: { owner: '6', reason: 'Ember caller-confirmed ownership ruling; manifest has no method unit.' },
    listOrphanedAliases: { owner: '6', reason: 'Ember caller-confirmed ownership ruling; manifest has no method unit.' },
  };
  function rank(unit: string, method: string): number {
    const actual = unit.includes(' :: ') ? unit.slice(unit.lastIndexOf(' :: ') + 4) : unit;
    if (actual === `interface:BrainEngine / ${method}`) return 0;
    if (new RegExp(`^interface:[^/]+ / ${method.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(actual)) return 1;
    if (new RegExp(`^class:(?:PGLiteEngine|PostgresEngine) / ${method.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(actual)) return 2;
    if (new RegExp(`^var:(?:READ_MEMBERS|WRITE_MEMBERS|CONTENT_MEMBERS|LEDGER_MEMBERS|PAGES_MEMBERS|OWNER_IPC_TYPED_READS|OWNER_IPC_TYPED_WRITES) / ${method.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(actual)) return 3;
    if (new RegExp(`^var:FAMILIES / [^/]+ / ${method.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(actual)) return 4;
    if (actual === `var:INTERFACE_METHODS / ${method}`) return 5;
    if (actual === `var:DOMAIN_OF / ${method}`) return 6;
    return actual.includes(method) ? 7 : 99;
  }
  function part(owner: string): string {
    const match = /^(\d+)/.exec(owner);
    return match ? `part ${match[1]}` : 'uncertain';
  }
  function slice(owner: string): string {
    return /^(?:8|9)\.\d+$/.test(owner) ? owner : '—';
  }
  const rows: Row[] = uncovered.map(method => {
    const ruling = rulings[method];
    if (ruling) return {
      method, owning_slice: '—', owning_part: part(ruling.owner), manifest_owner: ruling.owner,
      status: `confirmed by ruling: ${ruling.reason}`, manifest_unit: 'Ember ownership ruling', candidate_owners: ruling.owner,
    };
    const candidates = entries.map(entry => ({ ...entry, rank: rank(entry.unit, method) })).filter(entry => entry.rank < 99)
      .sort((a, b) => a.rank - b.rank || a.unit.localeCompare(b.unit));
    const bestRank = candidates[0]?.rank;
    const best = candidates.filter(candidate => candidate.rank === bestRank);
    const owners = [...new Set(best.map(candidate => candidate.owner))].sort();
    const owner = owners.length === 1 ? owners[0]! : 'uncertain';
    return {
      method, owning_slice: slice(owner), owning_part: part(owner), manifest_owner: owner,
      status: owners.length === 1 ? 'confirmed' : candidates.length ? 'uncertain: conflicting closest manifest units' : 'uncertain: no manifest unit matched',
      manifest_unit: best.length ? best.map(candidate => `${candidate.unit} → ${candidate.owner}`).join('; ') : '—',
      candidate_owners: owners.join(', ') || '—',
    };
  });
  for (const row of rows) {
    (row as Row & { presence: string }).presence = absent.has(row.method) ? 'absent_from_interface' : 'present_but_uncovered';
  }
  rows.sort((a, b) => a.owning_part.localeCompare(b.owning_part, undefined, { numeric: true }) || a.owning_slice.localeCompare(b.owning_slice, undefined, { numeric: true }) || a.method.localeCompare(b.method));
  const count = (items: readonly string[]) => Object.fromEntries([...new Set(items)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).map(key => [key, items.filter(item => item === key).length]));
  const result = {
    source: { repo, manifest: manifestPath, test_files: files.length, method_count: methods.size, interface_method_count: interfaceMethods.size, manifest_expected_count: expected.size, denominator: 'union of current callable interface and manifest BrainEngine/member-interface method units; absence remains a gap even with a test reference', evidence: 'static references only, not runtime proof; absent expected methods always fail', explicit_owner_rulings: rulings },
    total_uncovered: rows.length,
    total_absent: absent.size,
    counts: { by_part: count(rows.map(row => row.owning_part)), by_8_9_slice: count(rows.filter(row => row.owning_slice !== '—').map(row => row.owning_slice)) },
    rows,
  };
  const text = JSON.stringify(result, null, 2) + '\n';
  if (output) writeFileSync(resolve(output), text);
  else process.stdout.write(text);
}

void main();
