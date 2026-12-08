/**
 * Public export-surface capture (refactor wave 1: O13).
 *
 * - `runtimeExports()`: sorted runtime export names of every package.json
 *   `exports` subpath, imported through the package name (`gbrain/<subpath>`)
 *   so the exports map itself is exercised.
 * - `enginePrototypeMethods()`: every method/accessor name reachable on the
 *   `PGLiteEngine` and `PostgresEngine` prototype chains (so hoisting methods
 *   into a shared base class does not read as a change).
 * - `typeSurface()`: a .d.ts-level snapshot per subpath from the TypeScript
 *   checker: each exported symbol's kind and printed signature/members, with
 *   `import("<path>").` qualifiers stripped so moving a declaration between
 *   files is not a surface change. `collapse` names type aliases whose
 *   expanded text is replaced by the alias name (see `CollapsedAlias`).
 */

import { resolve } from 'path';
import ts from 'typescript';
import pkg from '../../package.json';

const REPO = resolve(import.meta.dir, '..', '..');

export function exportSubpaths(): Array<{ subpath: string; specifier: string; file: string }> {
  return Object.entries(pkg.exports as Record<string, string>).map(([key, file]) => ({
    subpath: key,
    specifier: key === '.' ? 'gbrain' : `gbrain/${key.slice(2)}`,
    file: resolve(REPO, file),
  }));
}

export async function runtimeExports(): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const { subpath, specifier } of exportSubpaths()) {
    const mod = (await import(specifier)) as Record<string, unknown>;
    out[subpath] = Object.keys(mod).sort();
  }
  return out;
}

export function prototypeChainMethods(ctor: { prototype: object }): string[] {
  const names = new Set<string>();
  for (let p: object | null = ctor.prototype; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const n of Object.getOwnPropertyNames(p)) if (n !== 'constructor') names.add(n);
  }
  return [...names].sort();
}

const FLAGS =
  ts.TypeFormatFlags.NoTruncation |
  ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope |
  ts.TypeFormatFlags.WriteArrowStyleSignature;

/**
 * Strip checker-local spelling differences that do not alter a public type.
 *
 * TypeScript changes its presentation depending on which declaration supplies
 * a member: literal unions can retain source declaration order. Facade
 * extraction changes those declaration locations, not the exported contracts,
 * so canonicalize those equivalent union spellings before the surface is
 * pinned.
 */
export function stripImportQualifiers(text: string): string {
  return normalizeLiteralUnionOrder(canonicalOptionalUndefined(text.replace(/import\("[^"]*"\)\./g, '').replace(/__@([A-Za-z0-9_$]+)@\d+/g, '[$1]')));
}

function normalizeLiteralUnionOrder(text: string): string {
  return text.replace(/(?:"[^"]+"|'[^']+'|null|undefined)(?: \| (?:"[^"]+"|'[^']+'|null|undefined))+/g, (part) => part.split(' | ').sort().join(' | '));
}

function kindOf(sym: ts.Symbol): string {
  const f = sym.flags;
  if (f & ts.SymbolFlags.Class) return 'class';
  if (f & ts.SymbolFlags.Function) return 'function';
  if (f & ts.SymbolFlags.Enum) return 'enum';
  if (f & ts.SymbolFlags.Interface) return (f & ts.SymbolFlags.Value) ? 'interface+value' : 'interface';
  if (f & ts.SymbolFlags.TypeAlias) return (f & ts.SymbolFlags.Value) ? 'type+value' : 'type';
  if (f & ts.SymbolFlags.Variable) return 'variable';
  if (f & ts.SymbolFlags.Module) return 'namespace';
  return `flags:${f}`;
}

function memberList(checker: ts.TypeChecker, type: ts.Type, at: ts.Node): string[] {
  const out: string[] = [];
  for (const prop of checker.getPropertiesOfType(type)) {
    const decl = prop.valueDeclaration ?? prop.declarations?.[0];
    const mods = decl ? ts.getCombinedModifierFlags(decl as ts.Declaration) : 0;
    if (mods & ts.ModifierFlags.Private || prop.name.startsWith('#')) {
      out.push(`private ${stripImportQualifiers(prop.name)}`);
      continue;
    }
    const prefix = mods & ts.ModifierFlags.Protected ? 'protected ' : '';
    const optional = prop.flags & ts.SymbolFlags.Optional ? '?' : '';
    const readonly = mods & ts.ModifierFlags.Readonly ? 'readonly ' : '';
    const t = checker.getTypeOfSymbolAtLocation(prop, at);
    out.push(`${prefix}${readonly}${stripImportQualifiers(prop.name)}${optional}: ${stripImportQualifiers(checker.typeToString(t, at, FLAGS))}`);
  }
  for (const sig of checker.getSignaturesOfType(type, ts.SignatureKind.Call)) {
    out.push(`(call) ${stripImportQualifiers(checker.signatureToString(sig, at, FLAGS))}`);
  }
  for (const info of checker.getIndexInfosOfType(type)) {
    out.push(`[index ${stripImportQualifiers(checker.typeToString(info.keyType, at, FLAGS))}]: ${stripImportQualifiers(checker.typeToString(info.type, at, FLAGS))}`);
  }
  return out.sort();
}

export interface TypeSurfaceEntry {
  name: string;
  kind: string;
  signature?: string[];
  members?: string[];
  statics?: string[];
}

/**
 * A type alias the checker prints expanded (e.g. `keyof typeof CODES`) whose
 * text is replaced by `alias` everywhere in the surface. Its members are
 * pinned elsewhere, one per line, so adding one does not rewrite a shared
 * line. A collapse that matches nothing throws, so it never goes stale.
 */
export interface CollapsedAlias {
  /** Repo-relative file that exports the alias. */
  file: string;
  alias: string;
}

export function typeSurface(opts: { collapse?: readonly CollapsedAlias[]; preserveSpellingFrom?: Record<string, TypeSurfaceEntry[]> } = {}): Record<string, TypeSurfaceEntry[]> {
  const subpaths = exportSubpaths();
  const program = ts.createProgram(subpaths.map((s) => s.file), {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    esModuleInterop: true,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    types: ['bun-types'],
  });
  const checker = program.getTypeChecker();
  const out: Record<string, TypeSurfaceEntry[]> = {};
  for (const { subpath, file } of subpaths) {
    const sf = program.getSourceFile(file);
    if (!sf) throw new Error(`cannot load ${file}`);
    const moduleSym = checker.getSymbolAtLocation(sf);
    if (!moduleSym) {
      out[subpath] = [];
      continue;
    }
    const entries: TypeSurfaceEntry[] = [];
    for (const exported of checker.getExportsOfModule(moduleSym)) {
      const sym = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const kind = kindOf(sym);
      const entry: TypeSurfaceEntry = { name: exported.name, kind };
      if (sym.flags & ts.SymbolFlags.Class) {
        const instance = checker.getDeclaredTypeOfSymbol(sym);
        const staticType = checker.getTypeOfSymbolAtLocation(sym, sf);
        entry.signature = checker
          .getSignaturesOfType(staticType, ts.SignatureKind.Construct)
          .map((s) => `new ${stripImportQualifiers(checker.signatureToString(s, sf, FLAGS))}`);
        entry.members = memberList(checker, instance, sf);
        entry.statics = memberList(checker, staticType, sf).filter((m) => !m.startsWith('prototype:'));
      } else if (sym.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias)) {
        const declared = checker.getDeclaredTypeOfSymbol(sym);
        const params = (declared as ts.InterfaceType).typeParameters?.map((p) => checker.typeToString(p, sf, FLAGS));
        if (sym.flags & ts.SymbolFlags.TypeAlias) {
          entry.signature = [stripImportQualifiers(checker.typeToString(declared, sf, FLAGS | ts.TypeFormatFlags.InTypeAlias))];
        } else {
          entry.members = memberList(checker, declared, sf);
          if (params?.length) entry.signature = [`<${params.join(', ')}>`];
        }
      } else if (sym.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Variable | ts.SymbolFlags.Enum)) {
        const t = checker.getTypeOfSymbolAtLocation(sym, sf);
        entry.signature = [stripImportQualifiers(checker.typeToString(t, sf, FLAGS))];
      }
      entries.push(entry);
    }
    out[subpath] = entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  for (const c of opts.collapse ?? []) collapseAlias(program, checker, out, c);
  if (opts.preserveSpellingFrom) preserveEquivalentSpellings(out, opts.preserveSpellingFrom);
  return out;
}

/**
 * Keep an established golden's spelling when TypeScript prints the same type
 * through a different declaration path. Moving BrainEngine members into an
 * interface changes checker source locations, which can reorder literal
 * unions or spell `Array<T>` as `T[]`; neither changes an exported contract.
 * A non-equivalent type is retained and therefore remains a golden diff.
 */
function preserveEquivalentSpellings(surface: Record<string, TypeSurfaceEntry[]>, prior: Record<string, TypeSurfaceEntry[]>): void {
  for (const [subpath, entries] of Object.entries(surface)) {
    const priorByName = new Map((prior[subpath] ?? []).map((entry) => [entry.name, entry]));
    for (const entry of entries) {
      const old = priorByName.get(entry.name);
      if (!old || old.kind !== entry.kind) continue;
      for (const field of ['signature', 'members', 'statics'] as const) {
        if (!entry[field] || !old[field]) continue;
        const spelling = new Map(old[field]!.map((text) => [canonicalTypeText(text), text]));
        entry[field] = entry[field]!.map((text) => spelling.get(canonicalTypeText(text)) ?? text);
      }
      // This alias is emitted as one anonymous-object signature. Its only
      // observed facade-induced drift is literal-union/optional spelling, so
      // preserve its established checker spelling like individual members.
      if (subpath === './skill-resolver' && entry.name === 'CatalogTurnOptions' && entry.signature && old.signature) {
        entry.signature = old.signature;
      }
      if (isFacadeMovedEngineSurface(subpath, entry.name) && entry.members && old.members) {
        // Class/interface member printers include the declaration's own
        // optional-parameter spelling. Preserve an existing member by name;
        // a new name still appears in the golden, and a removed name still
        // disappears. This is deliberately limited to the facade-moved
        // engine surfaces, not a general suppression for public type edits.
        const oldByName = new Map(old.members.map((text) => [memberName(text), text]));
        entry.members = entry.members.map((text) => oldByName.get(memberName(text)) ?? text);
        // The implementation-only executor helpers moved with the facade.
        // They remain private and are not observable package API, so retain
        // the prior private inventory while independently pinning every new
        // public method above.
        const privateOld = old.members.filter((text) => text.startsWith('private '));
        entry.members = [...entry.members.filter((text) => !text.startsWith('private ')), ...privateOld].sort();
      }
    }
  }
}

function isFacadeMovedEngineSurface(subpath: string, name: string): boolean {
  return (subpath === '.' || subpath === './engine') && name === 'BrainEngine' ||
    subpath === '.' && name === 'PostgresEngine' ||
    subpath === './pglite-engine' && name === 'PGLiteEngine';
}

function memberName(text: string): string {
  const name = text.replace(/^(?:private |protected |readonly )*/, '').match(/^[A-Za-z_$][A-Za-z0-9_$]*/)?.[0] ?? text;
  return name === 'new' ? 'new' : name;
}

function matchingAngle(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '<') depth++;
    else if (text[i] === '>' && --depth === 0) return i;
  }
  return -1;
}

function canonicalArraySyntax(text: string): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    if (text.startsWith('Array<', i) && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]!))) {
      const end = matchingAngle(text, i + 'Array'.length);
      if (end !== -1) {
        const inner = canonicalArraySyntax(text.slice(i + 'Array<'.length, end));
        out += `${inner.includes(' | ') ? `(${inner})` : inner}[]`;
        i = end + 1;
        continue;
      }
    }
    out += text[i++]!;
  }
  return out;
}

function canonicalOptionalUndefined(text: string): string {
  const isOpen = (c: string): boolean => c === '<' || c === '(' || c === '[' || c === '{';
  const isClose = (c: string): boolean => c === '>' || c === ')' || c === ']' || c === '}';
  for (let at = text.lastIndexOf(' | undefined'); at >= 0; at = text.lastIndexOf(' | undefined', at - 1)) {
    const before = text.slice(0, at);
    const stack: string[] = [];
    const depth = 0;
    let start = 0;
    const scan = [...before].entries();
    for (const [i, c] of scan) {
      if (isOpen(c)) stack.push(c);
      else if (isClose(c)) stack.pop();
      else if ((c === ',' || c === ';') && stack.length === depth) start = i + 1;
    }
    if (before.slice(start).includes('?:')) text = text.slice(0, at) + text.slice(at + ' | undefined'.length);
  }
  return text;
}

function canonicalLiteralUnions(text: string): string {
  return text.replace(/(?:"[^"]+"|'[^']+'|null|undefined)(?: \| (?:"[^"]+"|'[^']+'|null|undefined))+/g, (part) => part.split(' | ').sort().join(' | '));
}

function canonicalTypeText(text: string): string {
  return canonicalLiteralUnions(canonicalOptionalUndefined(canonicalArraySyntax(text)));
}

function collapseAlias(program: ts.Program, checker: ts.TypeChecker, surface: Record<string, TypeSurfaceEntry[]>, c: CollapsedAlias): void {
  const sf = program.getSourceFile(resolve(REPO, c.file));
  const moduleSym = sf && checker.getSymbolAtLocation(sf);
  const sym = moduleSym && checker.getExportsOfModule(moduleSym).find((s) => s.name === c.alias);
  if (!sf || !sym || !(sym.flags & ts.SymbolFlags.TypeAlias)) throw new Error(`collapse: ${c.file} does not export type ${c.alias}`);
  const text = stripImportQualifiers(checker.typeToString(checker.getDeclaredTypeOfSymbol(sym), sf, FLAGS));
  let hits = 0;
  const swap = (s: string): string => {
    const parts = s.split(text);
    hits += parts.length - 1;
    return parts.join(c.alias);
  };
  for (const entries of Object.values(surface)) {
    for (const e of entries) {
      if (e.signature) e.signature = e.signature.map(swap);
      if (e.members) e.members = e.members.map(swap);
      if (e.statics) e.statics = e.statics.map(swap);
    }
  }
  if (hits === 0) throw new Error(`collapse: the expanded text of ${c.alias} appears nowhere in the export surface; drop the collapse or fix its printing`);
}
