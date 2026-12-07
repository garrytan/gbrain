import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import { load } from 'js-yaml';
import ts from 'typescript';
import { activeSteps, activeTestFiles, packageTargets } from '../helpers/rust-workflow-inputs.ts';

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
  const files = new Set(activeTestFiles(value.jobs, false));
  for (const run of activeSteps(value.jobs, false)) {
    for (const match of run.matchAll(/\bscripts\/(?:run-with-receipt\.sh|require-executed-tests\.ts)\b/g)) files.add(match[0]);
  }
  files.add('bunfig.toml');
  files.add('test/postgres-unit-arms.txt');
  files.add('bun.lock');
  files.add('package.json');
  return [...files].sort();
}

function isRepositorySource(path: string): boolean {
  return path.startsWith('src/') || path.startsWith('test/') || path.startsWith('scripts/') || path.startsWith('vendor/') || path.startsWith('native/');
}

// Binary inputs (native addons, WASM grammars, archives) are dependencies, but their bytes are never scanned as source.
const BINARY = new Set(['.node', '.wasm', '.tar', '.gz', '.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.db', '.sqlite', '.bin', '.so', '.dylib', '.dll']);
const readSource = (file: string) => readFileSync(join(root, file), 'utf8');

function resolve(from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  for (const candidate of [base, `${base}.ts`, `${base}.mts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, posix.join(base, 'index.ts')]) {
    if (isRepositorySource(candidate) && existsSync(join(root, candidate)) && !statSync(join(root, candidate)).isDirectory()) return candidate;
  }
  return null;
}

function addResource(resources: Set<string>, path: string): void {
  if (!existsSync(join(root, path))) return;
  if (!statSync(join(root, path)).isDirectory()) { resources.add(path); return; }
  for (const entry of readdirSync(join(root, path), { recursive: true })) {
    const child = posix.join(path, entry.toString().replaceAll('\\', '/'));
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
    if (segments.every(segment => segment !== '.' && segment !== '..')) addResource(resources, posix.join(posix.dirname(file), ...segments));
  }
  // Resolve lexical constants and qualified path.join/resolve calls, including directory inventories. Dynamic
  // filenames under a statically known repository directory inherit that directory as their input set.
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const constants = new Map<string, ts.Expression>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(ast);
  const evaluate = (node: ts.Expression, seen = new Set<string>()): string | undefined => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (node.getText(ast) === 'import.meta.dir') return posix.dirname(file);
    if (ts.isIdentifier(node)) {
      if (seen.has(node.text)) return undefined;
      const value = constants.get(node.text);
      if (value) return evaluate(value, new Set([...seen, node.text]));
    }
    if (ts.isCallExpression(node)) {
      const name = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
      if (name === 'join' || name === 'resolve') {
        const segments = node.arguments.map(arg => evaluate(arg, seen));
        if (segments.every((segment): segment is string => segment !== undefined)) return posix.normalize(posix.join(...segments));
        // A loop's filename is unknown, but its directory is still a resolved input.
        if (segments[0] && /^(?:src|test|scripts|vendor)\//.test(segments[0])) return segments[0];
      }
    }
    return undefined;
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
      const isPath = name === 'join' || name === 'resolve';
      const isRead = /^(?:readFileSync|readdirSync|readFile|readdir)$/.test(name);
      const value = isPath ? evaluate(node) : isRead && node.arguments[0] ? evaluate(node.arguments[0]) : undefined;
      if (value && /^(?:src|test|scripts|vendor)\/.+/.test(value) && (isRead || value.startsWith('test/fixtures/'))) addResource(resources, value);
      else if (file.endsWith('.test.ts') && isRead && node.arguments[0] && /\b(?:ROOT|REPO)\b|import\.meta\.dir/.test(node.arguments[0].getText(ast))) {
        throw new Error(`unresolved repository read in ${file}: ${node.arguments[0].getText(ast)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return [...resources];
}

export function dependencyClosure(roots: string[], sources: Record<string, string> = {}, read = readSource): string[] {
  const pending = [...roots];
  const seen = new Set<string>();
  const processed = new Set<string>();
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  while (pending.length) {
    const file = pending.pop()!;
    if (processed.has(file) || !existsSync(join(root, file)) && !(file in sources)) continue;
    seen.add(file);
    processed.add(file);
    if (BINARY.has(extname(file).toLowerCase())) continue;
    const source = sources[file] ?? read(file);
    if (['.ts', '.mts', '.tsx', '.js', '.mjs'].includes(extname(file))) {
      let imports: ReturnType<typeof transpiler.scan>['imports'];
      try { imports = transpiler.scan(source).imports; }
      catch (error) { throw new Error(`cannot scan ${file}: ${error instanceof Error ? error.message : String(error)}`); }
      // Bun's scan omits require() calls in ES modules, which is how native-lock.ts loads its prebuilt .node files.
      const required = [...source.matchAll(/\brequire\(\s*(['"])([^'"\n]+)\1\s*\)/g)].map(match => ({ path: match[2]! }));
      for (const entry of [...imports, ...required]) {
        if (entry.path.startsWith('#')) { pending.push(...packageTargets(entry.path)); continue; }
        const resolved = resolve(file, entry.path);
        if (resolved) pending.push(resolved);
      }
    }
    for (const resource of literalResources(file, source)) {
      if (resource.startsWith('scripts/') || resource.startsWith('test/helpers/')) pending.push(resource);
      else seen.add(resource);
    }
    if (file === 'bunfig.toml') {
      for (const match of source.matchAll(/"(\.\/test\/[^"]+\.ts)"/g)) pending.push(match[1]!.slice(2));
    }
  }
  return [...seen].sort();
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
    const dependencies = dependencyClosure(roots);
    const missed = dependencies.filter(file => !matches(value.on.pull_request.paths, file));
    expect({ roots, dependencyCount: dependencies.length, missed }).toEqual({
      roots,
      dependencyCount: dependencies.length,
      missed: [],
    });
  });

  test('both events include test configuration and arm inventories', () => {
    for (const file of ['package.json', 'bun.lock', 'bunfig.toml', 'test/postgres-unit-arms.txt']) {
      for (const paths of [workflow().on.push.paths, workflow().on.pull_request.paths]) expect({ file, included: matches(paths, file) }).toEqual({ file, included: true });
    }
  });

  test('pushes trigger for the resolved execution graph too', () => {
    const value = workflow();
    expect(dependencyClosure(filesNamedByWorkflow(value)).filter(file => !matches(value.on.push.paths, file))).toEqual([]);
  });
});


describe('ownership review regressions', () => {
  test('B1 package alias targets belong to both workflow filters', () => {
    const dependencies = dependencyClosure(['test/e2e/shadow-seed-pieces.test.ts']);
    expect(dependencies).toContain('vendor/postgres/src/index.js');
    const aliases = Object.keys(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).imports);
    for (const alias of aliases) {
      const file = 'test/alias-addon-input.test.ts';
      const source = `import postgres from '${alias}'; describe.skipIf(!HAVE_ADDON)('alias', () => {});`;
      const throughAlias = dependencyClosure([file], { [file]: source });
      for (const target of packageTargets(alias)) {
        expect(throughAlias).toContain(target);
        for (const paths of [workflow().on.push.paths, workflow().on.pull_request.paths]) expect(matches(paths, target)).toBe(true);
      }
    }
    for (const paths of [workflow().on.push.paths, workflow().on.pull_request.paths]) {
      expect(matches(paths, 'vendor/postgres/src/index.js')).toBe(true);
    }
  });
  test('B3 join ROOT directory reads include actual fixture files', () => {
    const dependencies = dependencyClosure(['test/rust-cli-parity.serial.test.ts']);
    const fixture = 'test/fixtures/rust-cli-parity-brain/companies/acme-example.md';
    expect(dependencies).toContain(fixture);
    const virtual = 'test/directory-addon-input.test.ts';
    for (const expression of ["join(ROOT, 'test', 'fixtures', 'rust-cli-parity-brain')", "path.join(ROOT, 'test', 'fixtures', 'rust-cli-parity-brain')"]) {
      expect(dependencyClosure([virtual], { [virtual]: `const ROOT = resolve(import.meta.dir, '..'); readdirSync(${expression});` })).toContain(fixture);
    }
    expect(dependencies.filter(file => !matches([...workflow().on.push.paths, '!'+fixture], file))).toContain(fixture);
  });
  test('B3 coverage input includes the CJK source on both events', () => {
    const dependencies = dependencyClosure(['test/engine-parity/coverage.test.ts']);
    expect(dependencies).toContain('test/e2e/engine-parity-cjk.test.ts');
    expect(dependencies.filter(file => !matches([...workflow().on.push.paths, '!test/e2e/engine-parity-cjk.test.ts'], file))).toContain('test/e2e/engine-parity-cjk.test.ts');
    for (const paths of [workflow().on.push.paths, workflow().on.pull_request.paths]) {
      expect(matches(paths, 'test/e2e/engine-parity-cjk.test.ts')).toBe(true);
    }
  });
});

describe('round 2 dependency review regressions', () => {
  test('native writer-lock prebuilds are resolved inputs on both events', () => {
    const prebuilds = [...new Glob('native/locks/prebuilds/*.node').scanSync({ cwd: root })].map(file => file.replaceAll('\\', '/')).sort();
    expect(prebuilds.length).toBeGreaterThan(0);
    expect(dependencyClosure(['src/core/persistence/native-lock.ts'])).toEqual(expect.arrayContaining(prebuilds));
    expect(dependencyClosure(filesNamedByWorkflow(workflow()))).toEqual(expect.arrayContaining(prebuilds));
    for (const file of prebuilds) {
      expect({ file, push: matches(workflow().on.push.paths, file), pull_request: matches(workflow().on.pull_request.paths, file) })
        .toEqual({ file, push: true, pull_request: true });
    }
  });

  test('binary inputs are recorded as dependencies without being read as source', () => {
    const reads: string[] = [];
    const read = (file: string) => { reads.push(file); return readFileSync(join(root, file), 'utf8'); };
    const dependencies = dependencyClosure(['src/core/chunkers/code.ts', 'src/core/persistence/native-lock.ts'], {}, read);
    expect(dependencies.filter(file => file.endsWith('.wasm')).length).toBeGreaterThan(0);
    expect(dependencies.filter(file => file.endsWith('.node')).length).toBeGreaterThan(0);
    expect(reads).toEqual(expect.arrayContaining(['src/core/chunkers/code.ts', 'src/core/persistence/native-lock.ts']));
    expect(reads.filter(file => /\.(?:wasm|node)$/.test(file))).toEqual([]);
  });
});
