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
  if (hasInterpolatedTemplateLiteral(text)) return text;
  const withoutImports = stripCheckerImportQualifiers(text);
  return normalizeOutsideLiteralTokens(withoutImports, (safeText, literalToken) =>
    normalizeLiteralUnionOrder(canonicalOptionalUndefined(safeText.replace(/__@([A-Za-z0-9_$]+)@\d+/g, '[$1]')), literalToken));
}

function hasInterpolatedTemplateLiteral(text: string): boolean {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    if (kind === ts.SyntaxKind.TemplateHead || kind === ts.SyntaxKind.TemplateMiddle) return true;
  }
  return false;
}

function stripCheckerImportQualifiers(text: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const tokens: Array<{ kind: ts.SyntaxKind; start: number; end: number }> = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    tokens.push({ kind, start: scanner.getTokenPos(), end: scanner.getTextPos() });
  }
  let out = '';
  let cursor = 0;
  for (let index = 0; index + 4 < tokens.length; index++) {
    const [keyword, open, path, close, dot] = tokens.slice(index, index + 5);
    if (keyword!.kind !== ts.SyntaxKind.ImportKeyword || open!.kind !== ts.SyntaxKind.OpenParenToken ||
      path!.kind !== ts.SyntaxKind.StringLiteral || close!.kind !== ts.SyntaxKind.CloseParenToken || dot!.kind !== ts.SyntaxKind.DotToken) continue;
    out += text.slice(cursor, keyword!.start);
    cursor = dot!.end;
    index += 4;
  }
  return out + text.slice(cursor);
}

function normalizeOutsideLiteralTokens(text: string, normalize: (safeText: string, literalToken: string) => string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const literals: string[] = [];
  let prefix = '__gbrain_export_surface_literal_';
  while (text.includes(prefix)) prefix += '_';
  let safeText = '';
  let cursor = 0;
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    if (kind !== ts.SyntaxKind.StringLiteral && kind !== ts.SyntaxKind.NoSubstitutionTemplateLiteral &&
      kind !== ts.SyntaxKind.TemplateHead && kind !== ts.SyntaxKind.TemplateMiddle && kind !== ts.SyntaxKind.TemplateTail) continue;
    const start = scanner.getTokenPos();
    const end = scanner.getTextPos();
    const literal = text.slice(start, end);
    if (kind === ts.SyntaxKind.StringLiteral && !/[{};|<>()\[\]?&]/.test(scanner.getTokenValue()) &&
      !/__@[A-Za-z0-9_$]+@\d+/.test(literal)) continue;
    safeText += text.slice(cursor, start);
    safeText += `${prefix}${literals.length}__`;
    literals.push(literal);
    cursor = end;
  }
  safeText += text.slice(cursor);
  const literalToken = `${prefix}\\d+__`;
  return literals.reduce((normalized, literal, index) => normalized.replaceAll(`${prefix}${index}__`, () => literal), normalize(safeText, literalToken));
}

function normalizeLiteralUnionOrder(text: string, literalToken: string): string {
  const token = `(?:${literalToken}|"[^"]+"|'[^']+'|null|undefined)`;
  return text.replace(new RegExp(`${token}(?: \\| ${token})+`, 'g'), (part) => part.split(' | ').sort().join(' | '));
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

/**
 * Parsed files by path. Reading and parsing the 6,000 files is a quarter of a capture, and the golden test captures
 * twice, so captures share them. A file with an override is never shared.
 */
const parsedFiles = new Map<string, ts.SourceFile | undefined>();

/** A fresh checker-only source view: replacements and virtual files never touch the shared working tree. */
export function compilerHostWithSourceOverrides(options: ts.CompilerOptions, sources: Readonly<Record<string, string>> = {}): ts.CompilerHost {
  const overrides = new Map(Object.entries(sources).map(([file, text]) => [resolve(REPO, file), text]));
  const host = ts.createCompilerHost(options, true);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.readFile = file => overrides.get(resolve(REPO, file)) ?? readFile(file);
  host.fileExists = file => overrides.has(resolve(REPO, file)) || fileExists(file);
  host.getSourceFile = (file, languageVersion, onError, shouldCreateNewSourceFile) => {
    const text = overrides.get(resolve(REPO, file));
    return text === undefined ? getSourceFile(file, languageVersion, onError, shouldCreateNewSourceFile)
      : ts.createSourceFile(file, text, languageVersion, true);
  };
  return host;
}

export interface TypeSurfaceOptions {
  collapse?: readonly CollapsedAlias[];
  preserveSpellingFrom?: Record<string, TypeSurfaceEntry[]>;
  /** Absolute or repo-relative source paths, including files that exist only for this capture. */
  sourceOverrides?: Readonly<Record<string, string>>;
  /** Optional subset of package.json export subpath keys to capture; defaults to all subpaths. */
  subpaths?: readonly string[];
}

export function typeSurface(opts: TypeSurfaceOptions = {}): Record<string, TypeSurfaceEntry[]> {
  const out = computeTypeSurface(opts);
  globalThis.Bun?.gc?.(true);
  return out;
}

function computeTypeSurface(opts: TypeSurfaceOptions): Record<string, TypeSurfaceEntry[]> {
  const allSubpaths = exportSubpaths();
  const subpaths = opts.subpaths
    ? opts.subpaths.map((requested) => {
        const match = allSubpaths.find((entry) => entry.subpath === requested);
        if (!match) throw new Error(`unknown export subpath: ${requested}`);
        return match;
      })
    : allSubpaths;
  const options: ts.CompilerOptions = {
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
  };
  const host = compilerHostWithSourceOverrides(options, opts.sourceOverrides);
  const overridden = new Set(Object.keys(opts.sourceOverrides ?? {}).map((file) => resolve(REPO, file)));
  const parse = host.getSourceFile.bind(host);
  host.getSourceFile = (file, ...rest) => {
    if (overridden.has(resolve(REPO, file))) return parse(file, ...rest);
    if (!parsedFiles.has(file)) parsedFiles.set(file, parse(file, ...rest));
    return parsedFiles.get(file);
  };
  const program = ts.createProgram(subpaths.map((s) => s.file), options, host);
  const checker = program.getTypeChecker();
  // To print a type, the checker looks through every export of every file for other modules that also export it. That
  // only decides the `import("<path>").` qualifier, which is stripped below, and took more than half of the capture.
  program.getSourceFiles = () => [];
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
  if (opts.preserveSpellingFrom) preserveEquivalentSpellings(
    out,
    opts.preserveSpellingFrom,
    facadeDeclarationMoveEquivalences(program, checker, out, opts.preserveSpellingFrom),
    facadePrivateMoveEquivalences(program, out, opts.preserveSpellingFrom),
  );
  return out;
}

/**
 * Keep an established golden's spelling when TypeScript prints the same type
 * through a different declaration path. Moving BrainEngine members into an
 * interface changes checker source locations, which can reorder literal
 * unions or spell `Array<T>` as `T[]`; neither changes an exported contract.
 * A non-equivalent type is retained and therefore remains a golden diff.
 */
export function preserveEquivalentSpellings(surface: Record<string, TypeSurfaceEntry[]>, prior: Record<string, TypeSurfaceEntry[]>, facadeMoveEquivalent = new Set<string>(), facadePrivateMoveEquivalent = new Set<string>()): void {
  for (const [subpath, entries] of Object.entries(surface)) {
    const priorByName = new Map((prior[subpath] ?? []).map((entry) => [entry.name, entry]));
    for (const entry of entries) {
      const old = priorByName.get(entry.name);
      if (!old || old.kind !== entry.kind) continue;
      for (const field of ['signature', 'members', 'statics'] as const) {
        if (!entry[field] || !old[field]) continue;
        const spelling = new Map(old[field]!.map((text) => [canonicalTypeText(text), text]));
        entry[field] = entry[field]!.map((text) => {
          const key = `${subpath}\0${entry.name}\0${memberName(text)}`;
          return spelling.get(canonicalTypeText(text)) ?? (facadeMoveEquivalent.has(key) ? old[field]!.find((previous) => memberName(previous) === memberName(text)) ?? text : text);
        });
      }
      if (entry.members && old.members) {
        for (const previous of old.members.filter((text) => text.startsWith('private '))) {
          const key = `${subpath}\0${entry.name}\0${memberName(previous)}`;
          if (facadePrivateMoveEquivalent.has(key) && !entry.members.some((text) => memberName(text) === memberName(previous))) {
            entry.members.push(previous);
          }
        }
        entry.members.sort();
      }
    }
  }
}

function facadeDeclarationMoveEquivalences(program: ts.Program, checker: ts.TypeChecker, surface: Record<string, TypeSurfaceEntry[]>, prior: Record<string, TypeSurfaceEntry[]>): Set<string> {
  const brain = exportedType(program, checker, 'src/core/engine.ts', 'BrainEngine');
  const out = new Set<string>();
  for (const method of ['listPurgeProbeItems', 'readLinkedMember']) {
    const brainCurrent = surface['.']?.find((entry) => entry.name === 'BrainEngine')?.members?.find((text) => memberName(text) === method);
    const brainPrior = prior['.']?.find((entry) => entry.name === 'BrainEngine')?.members?.find((text) => memberName(text) === method);
    const brainMember = brain && checker.getPropertyOfType(brain, method);
    if (!brainCurrent || !brainPrior || canonicalTypeText(brainCurrent) !== canonicalTypeText(brainPrior) || !brainMember) continue;
    const brainType = checker.getTypeOfSymbolAtLocation(brainMember, brainMember.valueDeclaration ?? brainMember.declarations?.[0]!);
    for (const [subpath, file, name] of [
      ['./pglite-engine', 'src/core/pglite-engine.ts', 'PGLiteEngine'],
      ['.', 'src/core/postgres-engine.ts', 'PostgresEngine'],
    ] as const) {
      const engine = exportedType(program, checker, file, name);
      const member = engine && checker.getPropertyOfType(engine, method);
      if (!member) continue;
      const type = checker.getTypeOfSymbolAtLocation(member, member.valueDeclaration ?? member.declarations?.[0]!);
      if (equivalentMethodContracts(checker, type, brainType)) out.add(`${subpath}\0${name}\0${method}`);
    }
  }
  return out;
}

function facadePrivateMoveEquivalences(program: ts.Program, surface: Record<string, TypeSurfaceEntry[]>, prior: Record<string, TypeSurfaceEntry[]>): Set<string> {
  const out = new Set<string>();
  for (const [subpath, engineFile, facadeFile, name, facadeName, helpers] of [
    ['.', 'src/core/postgres-engine.ts', 'src/core/postgres-engine/facade-members.ts', 'PostgresEngine', 'PostgresFacadeMembers', ['chunkRead', 'cliReads', 'decideRead', 'writeMiscRead', 'writeMiscReads']],
    ['./pglite-engine', 'src/core/pglite-engine.ts', 'src/core/pglite-engine/facade-members.ts', 'PGLiteEngine', 'PgliteFacadeMembers', ['chunkRead', 'cliReads', 'writeMiscReads']],
  ] as const) {
    const current = surface[subpath]?.find((entry) => entry.name === name)?.members ?? [];
    const old = prior[subpath]?.find((entry) => entry.name === name)?.members ?? [];
    const engine = program.getSourceFile(resolve(REPO, engineFile));
    const facade = program.getSourceFile(resolve(REPO, facadeFile));
    for (const helper of helpers) {
      const privateMember = `private ${helper}`;
      if (!old.includes(privateMember) || current.some((text) => memberName(text) === helper) ||
        hasPrivateClassMemberDeclaration(engine, name, helper) || !hasPrivateClassMemberDeclaration(facade, facadeName, helper)) continue;
      out.add(`${subpath}\0${name}\0${helper}`);
    }
  }
  return out;
}

export function hasPrivateClassMemberDeclaration(source: ts.SourceFile | undefined, className: string, memberName: string): boolean {
  if (!source) return false;
  return source.statements.some((statement) => ts.isClassDeclaration(statement) && statement.name?.text === className &&
    statement.members.some((member) => Boolean(ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Private) &&
      !(ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Ambient) &&
      member.name !== undefined && ts.isIdentifier(member.name) && member.name.text === memberName));
}

/**
 * Unlike function-property assignability, TypeScript treats method parameters
 * bivariantly. Compare each signature contract directly so a facade cannot
 * hide a narrowed method parameter behind a declaration-move equivalence.
 */
export function equivalentMethodContracts(checker: ts.TypeChecker, left: ts.Type, right: ts.Type): boolean {
  const leftSignatures = checker.getSignaturesOfType(left, ts.SignatureKind.Call);
  const rightSignatures = checker.getSignaturesOfType(right, ts.SignatureKind.Call);
  return leftSignatures.length === rightSignatures.length && leftSignatures.every((signature, index) =>
    equivalentSignatureContract(checker, signature, rightSignatures[index]!));
}

function equivalentSignatureContract(checker: ts.TypeChecker, left: ts.Signature, right: ts.Signature): boolean {
  const leftParameters = left.getParameters();
  const rightParameters = right.getParameters();
  if (
    leftParameters.length !== rightParameters.length ||
    (left.typeParameters?.length ?? 0) !== (right.typeParameters?.length ?? 0)
  ) return false;
  for (let index = 0; index < leftParameters.length; index++) {
    const leftParameter = leftParameters[index]!;
    const rightParameter = rightParameters[index]!;
    if (parameterShape(leftParameter) !== parameterShape(rightParameter) ||
      !equivalentSymbolType(checker, leftParameter, rightParameter)) return false;
  }
  for (let index = 0; index < (left.typeParameters?.length ?? 0); index++) {
    const leftConstraint = checker.getBaseConstraintOfType(left.typeParameters![index]!);
    const rightConstraint = checker.getBaseConstraintOfType(right.typeParameters![index]!);
    if (!equivalentTypes(checker, leftConstraint, rightConstraint)) return false;
  }
  return equivalentTypes(checker, checker.getReturnTypeOfSignature(left), checker.getReturnTypeOfSignature(right));
}

function parameterShape(parameter: ts.Symbol): string {
  const declaration = parameter.valueDeclaration ?? parameter.declarations?.[0];
  const node = declaration && ts.isParameter(declaration) ? declaration : undefined;
  const optional = Boolean(parameter.flags & ts.SymbolFlags.Optional) || Boolean(node?.questionToken || node?.initializer);
  return `${optional}:${Boolean(node?.dotDotDotToken)}`;
}

function equivalentSymbolType(checker: ts.TypeChecker, left: ts.Symbol, right: ts.Symbol): boolean {
  const leftAt = left.valueDeclaration ?? left.declarations?.[0];
  const rightAt = right.valueDeclaration ?? right.declarations?.[0];
  if (!leftAt || !rightAt) return false;
  return equivalentTypes(checker, checker.getTypeOfSymbolAtLocation(left, leftAt), checker.getTypeOfSymbolAtLocation(right, rightAt));
}

function equivalentTypes(checker: ts.TypeChecker, left: ts.Type | undefined, right: ts.Type | undefined): boolean {
  return left === right || Boolean(left && right && checker.isTypeAssignableTo(left, right) && checker.isTypeAssignableTo(right, left));
}

function exportedType(program: ts.Program, checker: ts.TypeChecker, file: string, name: string): ts.Type | undefined {
  const source = program.getSourceFile(resolve(REPO, file));
  const module = source && checker.getSymbolAtLocation(source);
  const symbol = module && checker.getExportsOfModule(module).find((entry) => entry.name === name);
  return symbol ? checker.getDeclaredTypeOfSymbol(symbol) : undefined;
}

function memberName(text: string): string {
  return text.replace(/^(?:private |protected |readonly )*/, '').match(/^[A-Za-z_$][A-Za-z0-9_$]*/)?.[0] ?? text;
}

function isFacadeMovedEngineSurface(subpath: string, name: string): boolean {
  return (subpath === '.' || subpath === './engine') && name === 'BrainEngine' ||
    subpath === '.' && name === 'PostgresEngine' ||
    subpath === './pglite-engine' && name === 'PGLiteEngine';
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
    const array = text.startsWith('ReadonlyArray<', i) ? 'ReadonlyArray' : text.startsWith('Array<', i) ? 'Array' : null;
    if (array && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]!))) {
      const end = matchingAngle(text, i + array.length);
      if (end !== -1) {
        const inner = canonicalArraySyntax(text.slice(i + array.length + 1, end));
        const value = `${hasTopLevelOperator(inner, '|') || hasTopLevelOperator(inner, '&') ? `(${inner})` : inner}[]`;
        out += array === 'ReadonlyArray' ? `readonly ${value}` : value;
        i = end + 1;
        continue;
      }
    }
    out += text[i++]!;
  }
  return out;
}

function hasTopLevelOperator(text: string, operator: '|' | '&'): boolean {
  let depth = 0;
  for (const char of text) {
    if ('<([{'.includes(char)) depth++;
    else if ('>)]}'.includes(char)) depth--;
    else if (char === operator && depth === 0) return true;
  }
  return false;
}

function canonicalOptionalUndefined(text: string): string {
  for (let at = text.lastIndexOf(' | undefined'); at >= 0; at = text.lastIndexOf(' | undefined', at - 1)) {
    const before = text.slice(0, at);
    const unionDepth = nestingDepth(before, at);
    for (let optional = before.lastIndexOf('?: '); optional >= 0; optional = before.lastIndexOf('?: ', optional - 1)) {
      if (nestingDepth(before, optional) !== unionDepth) continue;
      if (!hasDelimiterAtDepth(before, optional + 3, at, unionDepth)) {
        text = text.slice(0, at) + text.slice(at + ' | undefined'.length);
      }
      break;
    }
  }
  return text;
}

function nestingDepth(text: string, end: number): number {
  let depth = 0;
  for (let i = 0; i < end; i++) {
    if ('<([{'.includes(text[i]!)) depth++;
    else if ('>)]}'.includes(text[i]!)) depth--;
  }
  return depth;
}

function hasDelimiterAtDepth(text: string, start: number, end: number, depth: number): boolean {
  let current = nestingDepth(text, start);
  for (let i = start; i < end; i++) {
    if ('<([{'.includes(text[i]!)) current++;
    else if ('>)]}'.includes(text[i]!)) current--;
    else if ((text[i] === ',' || text[i] === ';') && current === depth) return true;
  }
  return false;
}

function canonicalLiteralUnions(text: string): string {
  return text.replace(/(?:"[^"]+"|'[^']+'|null|undefined)(?: \| (?:"[^"]+"|'[^']+'|null|undefined))+/g, (part) => part.split(' | ').sort().join(' | '));
}

export function canonicalTypeText(text: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    // Keep literal syntax exact when a textual normalization could reinterpret its contents.
    if (token === ts.SyntaxKind.StringLiteral && /[{};|<>()\[\]?&]/.test(scanner.getTokenValue()) ||
      token === ts.SyntaxKind.NoSubstitutionTemplateLiteral || token === ts.SyntaxKind.TemplateHead) return text;
  }
  return canonicalArraySuffix(canonicalObjectFields(canonicalLiteralUnions(canonicalOptionalUndefined(stripOptionalParameterParens(canonicalArraySyntax(text))))));
}

function stripOptionalParameterParens(text: string): string {
  return text.replace(/(\w+\?: )\(([^()]+)\)(?=[,)])/g, '$1$2');
}

function canonicalArraySuffix(text: string): string {
  return text
    .replace(/readonly (\([^()]+\)|\{[^{}]*\}|[A-Za-z_$][A-Za-z0-9_$.]*)\[\]/g, 'ReadonlyArray<$1>')
    .replace(/(\([^()]+\)|\{[^{}]*\}|[A-Za-z_$][A-Za-z0-9_$.]*)\[\]/g, 'Array<$1>');
}

function canonicalObjectFields(text: string): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    if (text[i] !== '{') {
      out += text[i++]!;
      continue;
    }
    let depth = 0;
    let end = i;
    for (; end < text.length; end++) {
      if (text[end] === '{') depth++;
      else if (text[end] === '}' && --depth === 0) break;
    }
    if (end === text.length) return text;
    const body = text.slice(i + 1, end);
    const fields = splitTopLevel(body, ';').map(canonicalTypeText);
    // Call/construct/method overload order affects resolution. Only distinct,
    // ordinary property declarations are proven safe to reorder.
    const source = ts.createSourceFile('fields.ts', `type Fields = {${body}};`, ts.ScriptTarget.Latest, true);
    const declaration = source.statements[0];
    const members = declaration && ts.isTypeAliasDeclaration(declaration) && ts.isTypeLiteralNode(declaration.type) ? declaration.type.members : [];
    const names = members.map(member => ts.isPropertySignature(member) && member.type &&
      (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) || ts.isNumericLiteral(member.name)) ? member.name.text : undefined);
    const sortable = source.statements.length === 1 && members.length === fields.filter(field => field.trim()).length &&
      names.every(name => name !== undefined) && new Set(names).size === names.length;
    out += `{${(sortable ? fields.sort() : fields).join(';')}}`;
    i = end + 1;
  }
  return out;
}

function splitTopLevel(text: string, delimiter: string): string[] {
  const out: string[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if ('<([{'.includes(text[i]!)) depth++;
    else if ('>)]}'.includes(text[i]!)) depth--;
    else if (text[i] === delimiter && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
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
