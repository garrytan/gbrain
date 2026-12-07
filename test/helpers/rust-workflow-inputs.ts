// Static execution inputs for the addon workflow guards. Never execute workflow shell during discovery.
import Parser from 'web-tree-sitter';
import { Glob } from 'bun';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type WorkflowStep = { run?: string; if?: string | boolean };
export type WorkflowJob = { if?: string | boolean; steps?: WorkflowStep[] };
const root = join(import.meta.dir, '../..');
await Parser.init();
const shell = new Parser();
shell.setLanguage(await Parser.Language.load(require.resolve('tree-sitter-wasms/out/tree-sitter-bash.wasm')));

function disabled(condition: string | boolean | undefined): boolean {
  if (typeof condition === 'boolean') return !condition;
  if (condition === undefined) return false;
  // Unknown conditions cannot establish ownership. These are the existing addon jobs' event guards.
  return !["github.event_name != 'schedule'", "${{ !cancelled() && github.event_name != 'schedule' && needs.scope.result == 'success' }}"].includes(condition.trim());
}

// Only unconditional shell commands and the existing parity discovery loop confer ownership. Branches, function
// definitions, comments, heredocs and short-circuit lists cannot confer it merely by containing a test filename.
// Unknown conditional execution is deliberately not credited: the ownership check then names the missing test.
export function activeCommands(run: string): string[] {
  if (!/test\/.*\.test\.ts|scripts\/(?:require-executed-tests|run-with-receipt)/.test(run)) return [];
  const tree = shell.parse(run);
  try {
    if (tree.rootNode.hasError) throw new Error('cannot parse workflow shell for ownership: '+tree.rootNode.descendantsOfType('ERROR').map(n => n.text.slice(0,150)).join(';'));
    const commands: string[] = [];
    const assignments = new Map<string, string>();
    let laneEnabled = true;
    for (const node of tree.rootNode.namedChildren) {
      if (node.type === 'variable_assignment') {
        const index = node.text.indexOf('=');
        assignments.set(node.text.slice(0, index), node.text.slice(index + 1).replace(/^['"]|['"]$/g, ''));
      } else if (node.type === 'function_definition' && node.childForFieldName('name')?.text === 'lane') {
        const body = node.childForFieldName('body')?.text ?? '';
        laneEnabled = body.includes('$pool/') && body.includes('order.txt') && body.includes('.cmd');
      } else if (node.type === 'command') {
        const name = node.childForFieldName('name')?.text;
        if (['exit', 'return', 'exec', 'false'].includes(name ?? '')) break;
        if (name === 'lane' && laneEnabled) {
          const variables = [...node.text.matchAll(/\$([A-Za-z_]\w*)/g)].map(match => match[1]!);
          if (variables.every(variable => !assignments.has(variable) || /(?:bun test|GBRAIN_TEST_|DATABASE_URL|receipts)/.test(assignments.get(variable)!))) commands.push(node.text);
        } else if (/^(?:bun|bash|env|timeout)$/.test(name ?? '')) commands.push(node.text);
      } else if (node.type === 'while_statement') {
        const text = node.text;
        // Both workflows use this loop to enumerate parity files. Require both the active lane call and its input.
        const lane = node.descendantsOfType('command').find(command => command.childForFieldName('name')?.text === 'lane');
        const ls = node.descendantsOfType('command').find(command => command.childForFieldName('name')?.text === 'ls');
        if (lane && ls && /\btest\/engine-parity\/\*\.test\.ts\b/.test(ls.text)) commands.push(ls.text);
      }
    }
    return commands;
  } finally { tree.delete(); }
}

export function activeSteps(jobs: Record<string, WorkflowJob>): string[] {
  return Object.values(jobs).filter(job => !disabled(job.if)).flatMap(job =>
    (job.steps ?? []).filter(step => !disabled(step.if)).flatMap(step => activeCommands(step.run ?? '')));
}

export function activeTestFiles(jobs: Record<string, WorkflowJob>): string[] {
  const files = new Set<string>();
  for (const run of activeSteps(jobs)) for (const match of run.matchAll(/\btest\/[\w./*-]+\.test\.ts\b/g)) {
    if (match[0].includes('*')) for (const file of new Glob(match[0]).scanSync({ cwd: root })) files.add(file.replaceAll('\\', '/'));
    else files.add(match[0]);
  }
  return [...files].sort();
}

export function activeBackupProof(jobs: Record<string, WorkflowJob>): number | undefined {
  const commands = activeSteps(jobs);
  const line = commands.find(command => /^lane backup-rust-roundtrip all:\d+ test\/backup-rust-roundtrip\.test\.ts "\$t"$/.test(command));
  return line ? Number(line.match(/ all:(\d+) /)![1]) : undefined;
}

// Node imports maps may contain nested condition objects, arrays, and wildcard keys. Count every repository-local
// target, not just Bun's currently selected condition, so a conditional build cannot silently lose its trigger.
export function packageTargets(specifier: string): string[] {
  if (!specifier.startsWith('#')) return [];
  const imports = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { imports?: Record<string, unknown> }).imports ?? {};
  const key = Object.keys(imports).filter(key => key === specifier || key.includes('*') && specifier.startsWith(key.split('*')[0]!) && specifier.endsWith(key.split('*')[1]!))
    .sort((a, b) => b.length - a.length)[0];
  if (!key) throw new Error(`unresolved package import ${specifier}`);
  const wildcard = key.includes('*') ? specifier.slice(key.indexOf('*'), specifier.length - key.split('*')[1]!.length || undefined) : '';
  const targets = (value: unknown): string[] => typeof value === 'string' ? [value.replaceAll('*', wildcard)]
    : Array.isArray(value) ? value.flatMap(targets) : value && typeof value === 'object' ? Object.values(value).flatMap(targets) : [];
  const local = targets(imports[key]).filter(target => target.startsWith('./')).map(target => target.slice(2));
  if (!local.length) throw new Error(`package import ${specifier} has no repository-local target`);
  for (const target of local) if (!existsSync(join(root, target))) throw new Error(`package import ${specifier}: missing ${target}`);
  return local;
}
