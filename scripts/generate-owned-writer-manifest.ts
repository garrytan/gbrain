#!/usr/bin/env bun
/** Build a hash-bound scoped-writer manifest from the approved finite audit. */
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

type Args = { audit?: string; auditSha256?: string; cut?: string; owner?: string; out?: string; receipt?: string; sourceAdd?: string; sourceDel?: string; sources: string[] };
const ROOT = resolve(import.meta.dir, '..');
const OWNERS: Record<string, { baseline: string; command: string }> = {
  'check-engine-raw-sql-ratchet': { baseline: 'scripts/engine-raw-sql-baseline.tsv', command: 'bun scripts/check-engine-raw-sql-ratchet.ts' },
  'check-silent-read-catches': { baseline: 'scripts/silent-read-catches-baseline.tsv', command: 'bun scripts/check-silent-read-catches.ts' },
};
const AUDIT_OWNER: Record<string, string> = {
  'check-engine-raw-sql-ratchet': 'engine-raw-sql-ratchet',
  'check-silent-read-catches': 'silent-read-catches',
};
/** Finite Ember-approved mixed deltas; never infer a target from a disposition. */
const MIXED_TARGETS: Record<string, number> = {
  '71\tsrc/core/persistence/diagnostics.ts\texecute_raw': 7,
  '72\tsrc/core/persistence/diagnostics.ts\texecute_raw': 7,
  '72\tsrc/core/search/fact-relevance.ts\texecute_raw': 17,
  '73\tsrc/core/persistence/diagnostics.ts\texecute_raw': 7,
  '73\tsrc/core/search/fact-relevance.ts\texecute_raw': 17,
  '74\tsrc/core/persistence/diagnostics.ts\texecute_raw': 7,
  '74\tsrc/core/search/fact-relevance.ts\texecute_raw': 17,
  '75\tsrc/core/persistence/diagnostics.ts\texecute_raw': 7,
  '75\tsrc/core/search/fact-relevance.ts\texecute_raw': 17,
};

function sha256(text: string | Buffer): string { return createHash('sha256').update(text).digest('hex'); }
function fail(message: string): never { throw new Error(`manifest generator: ${message}`); }
function parseArgs(argv: string[]): Args {
  const args: Args = { sources: [] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--source') args.sources.push(argv[++i] ?? '');
    else if (flag === '--audit') args.audit = argv[++i];
    else if (flag === '--audit-sha256') args.auditSha256 = argv[++i];
    else if (flag === '--cut') args.cut = argv[++i];
    else if (flag === '--owner') args.owner = argv[++i];
    else if (flag === '--out') args.out = argv[++i];
    else if (flag === '--receipt') args.receipt = argv[++i];
    else if (flag === '--source-add') args.sourceAdd = argv[++i];
    else if (flag === '--source-del') args.sourceDel = argv[++i];
    else fail(`unknown argument ${flag}`);
  }
  if (!args.audit || !args.auditSha256 || !args.cut || !args.owner || !args.out || !args.receipt || args.sourceAdd === undefined || args.sourceDel === undefined) {
    fail('use --audit <tsv> --audit-sha256 <sha256> --cut <71..75> --owner <owner> [--source <path>...] --source-add <n> --source-del <n> --out <json> --receipt <tsv>');
  }
  if (!/^7[1-5]$/.test(args.cut)) fail('cut must be 71 through 75');
  if (!OWNERS[args.owner]) fail(`unsupported owner ${args.owner}`);
  if (!/^\d+$/.test(args.sourceAdd) || !/^\d+$/.test(args.sourceDel)) fail('source add and delete counts must be nonnegative integers');
  if (!/^[a-f0-9]{64}$/.test(args.auditSha256)) fail('audit hash must be a SHA-256');
  return args;
}

function baselineRow(baseline: string, key: string, duplicate: boolean): { oldRow: string; before: number; occurrence: number } {
  const [path, metric] = key.split('\t');
  const matches = baseline.split('\n').filter((line) => line.split('\t')[0] === path && line.split('\t')[1] === metric);
  if (matches.length !== 1 && !(duplicate && matches.length > 1)) fail(`expected exactly one baseline row for ${key}, found ${matches.length}`);
  const occurrence = duplicate ? 2 : 1;
  const fields = matches[occurrence - 1].split('\t');
  const before = Number(fields[2]);
  if (!Number.isSafeInteger(before) || before < 1) fail(`baseline row for ${key} has invalid count`);
  return { oldRow: matches[occurrence - 1], before, occurrence: 1 };
}
function observed(owner: string): Map<string, number> {
  const script = OWNERS[owner].command.split(' ').at(-1)!;
  const output = execFileSync('bun', [script, '--print'], { cwd: ROOT, encoding: 'utf8' });
  return new Map(output.trimEnd().split('\n').filter(Boolean).map((line) => {
    const fields = line.split('\t'); return [fields.slice(0, -1).join('\t'), Number(fields.at(-1))];
  }));
}

try {
  const args = parseArgs(process.argv.slice(2));
  const owner = OWNERS[args.owner!];
  const auditPath = resolve(ROOT, args.audit!);
  if (!existsSync(auditPath) || !lstatSync(auditPath).isFile()) fail(`missing approved audit ${auditPath}`);
  if (sha256(readFileSync(auditPath)) !== args.auditSha256) fail('approved audit hash changed');
  const baselinePath = join(ROOT, owner.baseline);
  const baseline = readFileSync(baselinePath, 'utf8');
  const current = observed(args.owner!);
  const lines = readFileSync(auditPath, 'utf8').trimEnd().split('\n');
  const selected = lines.slice(1).map((line) => line.split('\t')).filter(([cut, guard, _key, _metric, baselineCount, actual, disposition]) =>
    cut === args.cut && guard === AUDIT_OWNER[args.owner!] && (disposition === 'OWN_BASELINE_DUPLICATE' || (Number(baselineCount) > Number(actual))) && !disposition.startsWith('UNRESOLVED_'));
  if (selected.length === 0) fail(`no approved ${args.owner} entries for cut ${args.cut}`);
  const entries = selected.map(([, , path, metric, _baselineCount, actual, disposition, reason]) => {
    const key = `${path}\t${metric}`;
    const duplicate = disposition === 'OWN_BASELINE_DUPLICATE';
    const row = baselineRow(baseline, key, duplicate);
    const auditedActual = actual === '' ? 0 : Number(actual);
    const observedActual = current.get(key) ?? 0;
    const target = duplicate ? 0 : disposition.startsWith('MIXED_') ? MIXED_TARGETS[`${args.cut}\t${key}`] : observedActual;
    if (disposition.startsWith('MIXED_') && target === undefined) fail(`no explicit approved mixed target for ${args.cut} ${key}`);
    if (!Number.isSafeInteger(auditedActual) || auditedActual < 0 || !Number.isSafeInteger(observedActual) || observedActual < 0 || !Number.isSafeInteger(target) || target < 0 || target >= row.before) fail(`${key} is not an approved downward count`);
    if (!duplicate && observedActual !== auditedActual) fail(`${key} observed ${observedActual}, audited ${auditedActual}; source changed after approval`);
    return {
      key, oldRow: row.oldRow, occurrence: row.occurrence, before: row.before, target, observedActual,
      ownedDelta: row.before - target, heldCount: duplicate ? observedActual : target - observedActual, duplicate, operation: target === 0 ? 'delete' : 'replace', reason,
    };
  });
  // A stale-row repair can legitimately name a source deleted before this cut.
  // Bind every surviving entry source plus explicit final-cut sources; absent stale
  // sources are bound instead by final HEAD, baseline hash, oldRow and scanner count.
  const entrySources = entries.map((entry) => entry.key.split('\t')[0].split('#')[0]).filter((path) => existsSync(join(ROOT, path)));
  const sources = [...new Set([...args.sources, ...entrySources])].map((path) => {
    if (!path || path.startsWith('/') || path.includes('..')) fail(`invalid source path ${path}`);
    const absolute = join(ROOT, path);
    if (!existsSync(absolute)) fail(`missing source ${path}`);
    return { path, sha256: sha256(readFileSync(absolute)) };
  });
  const manifest = {
    version: 1,
    cutSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
    owner: args.owner,
    baseline: { path: owner.baseline, sha256: sha256(baseline) },
    sources,
    entries,
  };
  const out = resolve(ROOT, args.out!);
  const receipt = resolve(ROOT, args.receipt!);
  writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
  const receiptLines = ['cut\towner\taudit_sha256\tkey\tbefore\ttarget\tobserved_actual\tsource_add\tsource_del\tcommand\treason', ...entries.map((entry) =>
    [args.cut, args.owner, args.auditSha256, entry.key.replace('\t', ' '), entry.before, entry.target, entry.observedActual, args.sourceAdd, args.sourceDel, owner.command, entry.reason].join('\t'))];
  writeFileSync(receipt, receiptLines.join('\n') + '\n');
  console.log(`manifest generator: wrote ${entries.length} ${args.owner} entry(ies)`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
