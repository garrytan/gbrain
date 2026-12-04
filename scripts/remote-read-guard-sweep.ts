#!/usr/bin/env bun
/**
 * The remote read guard sweep (multi-user lane L3, slice g4; coordinator ruling EMBER-L3-g4S5-findings:1736-PST).
 *
 * Every member of OWNER_IPC_REMOTE_READS (the frozen hand list and the typed additions, owner-ipc/routes.ts) is one a remote
 * client may call with arguments it chose. This lists each such member that takes a declared parameter and has none of:
 *   - a row of test/fixtures/served-member-lists/a1-arg-guards.tsv (a known open hazard),
 *   - a row of test/fixtures/served-member-lists/a1-hand-reads.tsv (a hand read with a class),
 *   - a name in the code of a server guard file (served/remote-*.ts, served/retrieval-event-policy.ts), as a table key or a quoted name.
 * A member with no declared parameter takes nothing from the client, and the text-only functions below take only text, so neither is listed.
 * A member whose declaration is not found is listed (no argument is not proven). The rule reads parameters, not what the store does
 * with them: a listed member is one nobody has classified, not one that leaks.
 *
 * Usage: `bun scripts/remote-read-guard-sweep.ts` prints each listed member with its parameters and the count, and exits 1 when the count is not 0.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';
import { OWNER_IPC_REMOTE_READS } from '../src/core/rust-engine/owner-ipc/routes.ts';

/** Remote members whose arguments are text only: each is a function of its texts, naming no source, page, member or id. */
export const TEXT_ONLY_READS: ReadonlyMap<string, string> = new Map([
  ['computeFactFingerprints', 'the SQL fingerprint of each text (gbrain_fact_fingerprint over unnest of the texts)'],
  ['wordLexemes', 'the full-text lexemes of each word (to_tsvector over unnest of the words)'],
  ['matchHeadStems', 'a pure function of its heads and terms (served-remote-g1-facts-recall)'],
  ['normalizeFenceLines', 'a pure fence-line normalization of the bodies and timelines it is given (served-remote-g1-body)'],
]);

const PIN_FILE = 'test/fixtures/served-member-lists/a1-arg-guards.tsv';
const HAND_FILE = 'test/fixtures/served-member-lists/a1-hand-reads.tsv';
const GUARD_DIR = 'src/core/rust-engine/served';

export interface SweepInputs {
  remote: readonly string[];
  pins: ReadonlySet<string>;
  classed: ReadonlySet<string>;
  guarded: ReadonlySet<string>;
  /** The declared parameters of each engine member, as `name:type`. */
  params: ReadonlyMap<string, readonly string[]>;
  textOnly: ReadonlyMap<string, string>;
}

export interface OpenRead { member: string; params: string[] }

/** The remote members with a declared parameter and no row, class, guard name or text-only reason, sorted by name. */
export function sweepRemoteReads(i: SweepInputs): OpenRead[] {
  return [...i.remote].sort().flatMap(member => {
    if (i.pins.has(member) || i.classed.has(member) || i.guarded.has(member) || i.textOnly.has(member)) return [];
    const params = i.params.get(member);
    if (params && params.length === 0) return [];
    return [{ member, params: params ? [...params] : ['?'] }];
  });
}

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** The members among `members` that `source` names in code: as `  name:` (a table key) or `'name'` (a quoted name, but not `Type['name']`, which only borrows the member's type). */
export function guardedNames(source: string, members: readonly string[]): Set<string> {
  const code = stripComments(source);
  return new Set(members.filter(m => new RegExp(`(^\\s+${m}:)|((?<![\\w\\])]\\[)'${m}')`, 'm').test(code)));
}

const tsvMembers = (text: string): Set<string> => new Set(text.split('\n').filter(line => line !== '' && !line.startsWith('#')).slice(1).map(line => line.split('\t')[0]!));

/** The parameters of each member declared as a method signature in engine.ts and the engine-members files. */
function declaredParams(root: string): Map<string, string[]> {
  const files = ['src/core/engine.ts', ...readdirSync(join(root, 'src/core/engine-members')).filter(f => f.endsWith('.ts')).map(f => `src/core/engine-members/${f}`)];
  const found = new Map<string, string[]>();
  for (const file of files) {
    const tree = ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isMethodSignature(node) && ts.isIdentifier(node.name)) found.set(node.name.text, node.parameters.map(p => `${p.name.getText()}:${p.type?.getText() ?? ''}`));
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return found;
}

/** The inputs of the sweep as the tree at `root` has them. */
export function loadSweepInputs(root: string): SweepInputs {
  const remote = [...OWNER_IPC_REMOTE_READS];
  const guardSource = readdirSync(join(root, GUARD_DIR)).filter(f => /^remote-.*\.ts$/.test(f) || f === 'retrieval-event-policy.ts')
    .map(f => readFileSync(join(root, GUARD_DIR, f), 'utf8')).join('\n');
  return {
    remote,
    pins: tsvMembers(readFileSync(join(root, PIN_FILE), 'utf8')),
    classed: tsvMembers(readFileSync(join(root, HAND_FILE), 'utf8')),
    guarded: guardedNames(guardSource, remote),
    params: declaredParams(root),
    textOnly: TEXT_ONLY_READS,
  };
}

if (import.meta.main) {
  const open = sweepRemoteReads(loadSweepInputs(join(import.meta.dir, '..')));
  for (const r of open) console.log(`${r.member}\t${r.params.join(', ')}`);
  console.log(`open remote reads: ${open.length}`);
  process.exit(open.length === 0 ? 0 : 1);
}
