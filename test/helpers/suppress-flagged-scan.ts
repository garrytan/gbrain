/**
 * Which BrainEngine members take a flag-suppression switch, read from the types: every parameter path that ends at a
 * property named `suppressFlagged` or `suppress_flagged` (test/rust-engine-seeded-suppress-flagged.test.ts).
 *
 * The walk enters every overload, type parameter (by its constraint), union and intersection member, mapped-type
 * property, array and tuple element, and index-signature value. A type nested deeper than the limit throws, so a scan
 * never misses a switch in silence.
 */
import ts from 'typescript';
import { resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..', '..');
const SWITCHES = new Set(['suppressFlagged', 'suppress_flagged']);
const MAX_DEPTH = 12;

/** Library and runtime types that carry no read option. */
const OPAQUE = new Set(['Date', 'Map', 'Set', 'ReadonlyMap', 'ReadonlySet', 'Promise', 'Float32Array', 'Uint8Array', 'Buffer', 'RegExp', 'AbortSignal', 'Function']);

function switchPaths(checker: ts.TypeChecker, type: ts.Type, path: string, depth: number, seen: Set<ts.Type>, out: Set<string>): void {
  if (depth > MAX_DEPTH) throw new Error(`suppress-flagged scan: ${path} nests deeper than ${MAX_DEPTH}`);
  if (seen.has(type)) return;
  seen.add(type);
  try {
    if (type.flags & ts.TypeFlags.TypeParameter) {
      const base = checker.getBaseConstraintOfType(type);
      if (base && base !== type) switchPaths(checker, base, path, depth + 1, seen, out);
      return;
    }
    if (type.isUnionOrIntersection()) {
      for (const part of type.types) switchPaths(checker, part, path, depth + 1, seen, out);
      return;
    }
    if (!(type.flags & ts.TypeFlags.Object)) return;
    const name = type.getSymbol()?.getName() ?? type.aliasSymbol?.getName();
    if (name && OPAQUE.has(name)) return;
    if (checker.isArrayType(type) || checker.isTupleType(type)) {
      for (const element of checker.getTypeArguments(type as ts.TypeReference)) switchPaths(checker, element, `${path}[]`, depth + 1, seen, out);
      return;
    }
    if (type.getCallSignatures().length > 0 && type.getProperties().length === 0) return; // a callback
    for (const prop of type.getProperties()) {
      const at = `${path}.${prop.getName()}`;
      if (SWITCHES.has(prop.getName())) { out.add(at); continue; }
      switchPaths(checker, checker.getTypeOfSymbol(prop), at, depth + 1, seen, out);
    }
    for (const info of checker.getIndexInfosOfType(type)) switchPaths(checker, info.type, `${path}[*]`, depth + 1, seen, out);
  } finally {
    seen.delete(type);
  }
}

/** A member's suppression switches, and arguments built from its types that turn every one of them on. */
export interface SwitchMember {
  /** Parameter paths that end at a switch, e.g. `opts.eligibility.suppressFlagged`. */
  paths: string[];
  /** Arguments for the first overload that has a switch: every required field filled, every switch `true`. */
  args: unknown[];
  /** That overload's parameter names, which the paths start with. */
  params: string[];
}

/**
 * A copy of `member`'s arguments with only the switch at `path` on (every other switch removed), so each switch is
 * tried alone: a member may refuse one switch by name and forward another.
 */
export function argsWithOnly(member: SwitchMember, path: string): unknown[] {
  const strip = (value: unknown, at: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => strip(item, `${at}[]`));
    if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const here = `${at}.${key}`;
      if (SWITCHES.has(key)) { if (here === path) out[key] = true; continue; }
      out[key] = strip(item, here);
    }
    return out;
  };
  return member.args.map((arg, i) => strip(arg, member.params[i]!));
}

const nullish = (t: ts.Type): boolean => (t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void)) !== 0;

/** A value of `type`, with every switch under it set; `null` when no value can be built (a callback, a class). */
function synth(checker: ts.TypeChecker, type: ts.Type, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Error('suppress-flagged scan: argument nests too deep to build');
  if (type.flags & ts.TypeFlags.TypeParameter) {
    const base = checker.getBaseConstraintOfType(type);
    return base && base !== type ? synth(checker, base, depth + 1) : {};
  }
  if (type.flags & ts.TypeFlags.StringLiteral) return (type as ts.StringLiteralType).value;
  if (type.flags & ts.TypeFlags.NumberLiteral) return (type as ts.NumberLiteralType).value;
  if (type.flags & ts.TypeFlags.BooleanLiteral) return checker.typeToString(type) === 'true';
  if (type.flags & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral)) return 'alice-example';
  if (type.flags & ts.TypeFlags.Number) return 1;
  if (type.flags & ts.TypeFlags.Boolean) return false;
  if (type.flags & ts.TypeFlags.BigInt) return 1n;
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return {};
  if (type.isUnion()) {
    const parts = type.types.filter((t) => !nullish(t));
    const withSwitch = parts.find((t) => { const o = new Set<string>(); switchPaths(checker, t, '', 0, new Set(), o); return o.size > 0; });
    const pick = withSwitch ?? parts.find((t) => t.flags & ts.TypeFlags.Object) ?? parts[0];
    return pick ? synth(checker, pick, depth + 1) : undefined;
  }
  if (type.isIntersection()) {
    return Object.assign({}, ...type.types.map((t) => synth(checker, t, depth + 1)).filter((v) => v && typeof v === 'object'));
  }
  if (!(type.flags & ts.TypeFlags.Object)) return undefined;
  const name = type.getSymbol()?.getName() ?? type.aliasSymbol?.getName();
  if (name === 'Date') return new Date('2026-03-01T00:00:00Z');
  if (name === 'Float32Array') return new Float32Array([0.5, 0.5, 0.5, 0.5]);
  if (name === 'Uint8Array' || name === 'Buffer') return new Uint8Array([1]);
  if (name === 'Map' || name === 'ReadonlyMap') return new Map();
  if (name === 'Set' || name === 'ReadonlySet') return new Set();
  if (name && OPAQUE.has(name)) return null;
  if (checker.isTupleType(type)) return checker.getTypeArguments(type as ts.TypeReference).map((t) => synth(checker, t, depth + 1));
  if (checker.isArrayType(type)) return [synth(checker, checker.getTypeArguments(type as ts.TypeReference)[0]!, depth + 1)];
  if (type.getCallSignatures().length > 0) return null;
  const out: Record<string, unknown> = {};
  for (const prop of type.getProperties()) {
    const key = prop.getName();
    if (SWITCHES.has(key)) { out[key] = true; continue; }
    const propType = checker.getTypeOfSymbol(prop);
    const onPath = (() => { const o = new Set<string>(); switchPaths(checker, propType, '', 0, new Set(), o); return o.size > 0; })();
    if (!onPath && (prop.flags & ts.SymbolFlags.Optional)) continue;
    const value = synth(checker, propType, depth + 1);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** For each member of `members` on BrainEngine: its suppression switches and arguments that set them (no entry when none). */
export function suppressFlaggedMembers(members: readonly string[]): Record<string, SwitchMember> {
  const file = resolve(REPO, 'src/core/engine.ts');
  const program = ts.createProgram([file], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, noEmit: true, strict: true, skipLibCheck: true });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  if (!source) throw new Error('suppress-flagged scan: src/core/engine.ts did not load');
  let engine: ts.Type | undefined;
  ts.forEachChild(source, (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'BrainEngine') engine = checker.getTypeAtLocation(node);
  });
  if (!engine) throw new Error('suppress-flagged scan: BrainEngine not found');
  const result: Record<string, SwitchMember> = {};
  for (const member of members) {
    const prop = engine.getProperty(member);
    if (!prop) throw new Error(`suppress-flagged scan: ${member} is not a BrainEngine member`);
    const out = new Set<string>();
    let args: unknown[] | undefined;
    let params: string[] = [];
    for (const signature of checker.getTypeOfSymbol(prop).getCallSignatures()) {
      const before = out.size;
      for (const param of signature.getParameters()) {
        switchPaths(checker, checker.getTypeOfSymbol(param), param.getName(), 0, new Set(), out);
      }
      if (out.size > before && !args) {
        args = signature.getParameters().map((param) => synth(checker, checker.getTypeOfSymbol(param), 0));
        params = signature.getParameters().map((param) => param.getName());
      }
    }
    if (out.size) result[member] = { paths: [...out].sort(), args: args ?? [], params };
  }
  return result;
}
