import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { load } from 'js-yaml';

const root = join(import.meta.dir, '../..');
const workflowPath = process.env.RUST_ENGINE_WORKFLOW ?? join(root, '.github/workflows/rust-engine.yml');
type Step = { run?: string };
type Job = { steps?: Step[] };
type Workflow = { on: { pull_request: { paths: string[] }; push: { paths: string[] } }; jobs: Record<string, Job> };

function workflow(): Workflow {
  return load(readFileSync(workflowPath, 'utf8')) as Workflow;
}

// GitHub's paths filters apply in order: a later positive can restore a previous exclusion.
function matches(paths: string[], file: string): boolean {
  let included = false;
  for (const pattern of paths) {
    const positive = !pattern.startsWith('!');
    if (globRegExp(positive ? pattern : pattern.slice(1)).test(file)) included = positive;
  }
  return included;
}

function globRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (glob.startsWith('**/', i)) { out += '(?:.*/)?'; i += 2; }
    else if (glob.startsWith('**', i)) { out += '.*'; i += 1; }
    else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

function filesNamedByWorkflow(value: Workflow): string[] {
  const files = new Set<string>();
  for (const job of Object.values(value.jobs)) for (const step of job.steps ?? []) {
    const run = step.run ?? '';
    // The workflow's test command lines are the source of truth. Globbed parity suites expand at test time.
    for (const match of run.matchAll(/\btest\/[\w./*-]+\.test\.ts\b/g)) {
      if (match[0].includes('*')) for (const file of new Glob(match[0]).scanSync({ cwd: root })) files.add(file);
      else files.add(match[0]);
    }
    // These are test execution/receipt helpers, not build or setup scripts. Their resource literals are part of
    // the test's execution graph even though shell does not expose them through TypeScript imports.
    for (const match of run.matchAll(/\bscripts\/(?:run-with-receipt\.sh|require-executed-tests\.ts)\b/g)) files.add(match[0]);
  }
  return [...files].sort();
}

function isRepositorySource(path: string): boolean {
  return path.startsWith('src/') || path.startsWith('test/') || path.startsWith('scripts/');
}

function resolve(from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = normalize(join(dirname(from), specifier));
  for (const candidate of [base, `${base}.ts`, `${base}.mts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, join(base, 'index.ts')]) {
    if (isRepositorySource(candidate) && existsSync(join(root, candidate)) && !statSync(join(root, candidate)).isDirectory()) return candidate;
  }
  return null;
}

function addResource(resources: Set<string>, path: string): void {
  if (!existsSync(join(root, path))) return;
  if (!statSync(join(root, path)).isDirectory()) { resources.add(path); return; }
  for (const entry of readdirSync(join(root, path), { recursive: true })) {
    const child = join(path, entry.toString());
    if (!statSync(join(root, child)).isDirectory()) resources.add(child);
  }
}

function literalResources(file: string, source: string): string[] {
  const resources = new Set<string>();
  // Subprocess entrypoints and fixture reads are not imports. Keep this constrained to repository paths so output
  // files and arbitrary user data cannot become dependencies merely by looking like strings. The quote is group 1;
  // the path is group 2, so a matching close quote is required instead of accidentally backreferencing the path.
  for (const match of source.matchAll(/(["'`])((?:scripts|test\/fixtures|test\/helpers|src)\/[\w./-]+(?:\.ts|\.sh|\.json|\.jsonl|\.sql|\.tar)?)\1/g)) addResource(resources, match[2]!);
  // Statically resolve the repository-local join(import.meta.dir, '...') form used by fixture reads and spawned
  // helpers. This bounded form deliberately ignores computed segments and paths outside the test directory.
  for (const match of source.matchAll(/join\(import\.meta\.dir((?:\s*,\s*["'][A-Za-z0-9_.-]+["'])+)\s*\)/g)) {
    const segments = [...match[1]!.matchAll(/["']([A-Za-z0-9_.-]+)["']/g)].map(part => part[1]!);
    if (segments.every(segment => segment !== '.' && segment !== '..')) addResource(resources, join(dirname(file), ...segments));
  }
  return [...resources];
}

export function dependencyClosure(roots: string[]): string[] {
  const pending = [...roots];
  const seen = new Set<string>();
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  while (pending.length) {
    const file = pending.pop()!;
    if (!isRepositorySource(file) || seen.has(file) || !existsSync(join(root, file))) continue;
    seen.add(file);
    const source = readFileSync(join(root, file), 'utf8');
    if (['.ts', '.mts', '.tsx', '.js', '.mjs'].includes(extname(file))) {
      let imports: ReturnType<typeof transpiler.scan>['imports'];
      try { imports = transpiler.scan(source).imports; }
      catch (error) { throw new Error(`cannot scan ${file}: ${error instanceof Error ? error.message : String(error)}`); }
      for (const entry of imports) {
        const resolved = resolve(file, entry.path);
        if (resolved) pending.push(resolved);
      }
    }
    pending.push(...literalResources(file, source));
  }
  return [...seen].sort();
}

function isWorkflowRelevant(file: string): boolean {
  // `src/cli.ts` dynamically loads the dispatcher, whose static closure reaches broad command/core surfaces. Keep
  // this intentional broad trigger rather than pretending that a partial path list proves the complete CLI graph.
  return isRepositorySource(file);
}

describe('rust-engine.yml dependency path filter', () => {
  test('walker discovers workflow receipt helper, spawned child, and expanded seed fixture files', () => {
    const dependencies = dependencyClosure(filesNamedByWorkflow(workflow()));
    expect(dependencies).toEqual(expect.arrayContaining([
      'scripts/require-executed-tests.ts',
      'test/helpers/deferred-tally-child.ts',
    ]));
    const fixtureFiles = dependencies.filter(file => file.startsWith('test/fixtures/shadow-format7-seed/'));
    expect(fixtureFiles.length).toBeGreaterThan(0);
    expect(fixtureFiles.every(file => !statSync(join(root, file)).isDirectory())).toBe(true);
  });

  test('pull requests trigger when any Rust-addon test dependency changes', () => {
    const value = workflow();
    const roots = filesNamedByWorkflow(value);
    expect(roots.length).toBeGreaterThan(0);
    const dependencies = dependencyClosure(roots).filter(isWorkflowRelevant);
    const missed = dependencies.filter(file => !matches(value.on.pull_request.paths, file));
    expect({ roots, dependencyCount: dependencies.length, missed }).toEqual({
      roots,
      dependencyCount: dependencies.length,
      missed: [],
    });
  });

  test('pushes include lockfile and package build changes', () => {
    for (const file of ['package.json', 'bun.lock']) expect(matches(workflow().on.push.paths, file)).toBe(true);
  });
});
