/**
 * The trust floors a remote caller can name in the arguments of the typed reads it reaches over the served wire, read
 * from the BrainEngine types (test/rust-served-trust-floor-inventory.test.ts pins served/remote-trust-floor.ts
 * TRUST_FLOOR_PATHS to it). A floor is any parameter or property whose type is a trust tier (trust/tier.ts TrustTier,
 * optionally undefined, or any union of tier literals and nothing else). Every overload is read, a type parameter is read as its
 * constraint, a mapped type's properties, array elements (`[]`) and index signature values (`[*]`) are walked, and
 * nesting too deep fails the scan rather than being skipped. A path is `<argument index>` then each property name down to the floor, joined by `.`; a part
 * that may be left out (an optional parameter or property) ends in `?`, and the floor itself carries no mark.
 */
import ts from 'typescript';
import { join } from 'node:path';
import { TRUST_TIERS } from '../../src/core/trust/tier.ts';

/** A tier type is a union of these and nothing else (a narrower alias such as `'user_confirmed' | 'tool_observed'` included). */
const TIER_VALUES: readonly string[] = TRUST_TIERS;
/** Deeper nesting than this fails the scan instead of being skipped. */
const MAX_DEPTH = 6;

export function trustFloorInventory(root: string, members: Iterable<string>): Record<string, string[]> {
  const engineFile = join(root, 'src/core/engine.ts');
  const program = ts.createProgram([engineFile], {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true, noEmit: true, skipLibCheck: true, strict: true, types: [],
  });
  const checker = program.getTypeChecker();
  let iface: ts.InterfaceDeclaration | undefined;
  ts.forEachChild(program.getSourceFile(engineFile)!, n => { if (ts.isInterfaceDeclaration(n) && n.name.text === 'BrainEngine') iface = n; });
  if (!iface) throw new Error('BrainEngine not found in src/core/engine.ts');
  const engine = checker.getTypeAtLocation(iface);
  /** True for a trust tier type (every member a tier literal, undefined allowed, at least one tier). */
  const isTier = (t: ts.Type): boolean => {
    const parts = (t.isUnion() ? t.types : [t]).filter(p => !(p.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
    if (!parts.length || !parts.every(p => p.isStringLiteral())) return false;
    return parts.every(p => TIER_VALUES.includes((p as ts.StringLiteralType).value));
  };
  const optional = (sym: ts.Symbol, decl: ts.Declaration | undefined, t: ts.Type): boolean =>
    (sym.flags & ts.SymbolFlags.Optional) !== 0 || (!!decl && ts.isParameter(decl) && (!!decl.questionToken || !!decl.initializer))
    || (t.isUnion() && t.types.some(p => p.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
  const SKIP = /^(Date|Promise|Map|Set|ReadonlyMap|ReadonlySet|Function|Uint8Array|Buffer)$/;
  /** A type parameter read as its constraint, so `T extends { minTrust?: TrustTier }` is walked. */
  const resolved = (t: ts.Type): ts.Type => (t.flags & ts.TypeFlags.TypeParameter ? checker.getBaseConstraintOfType(t) ?? t : t);
  const walk = (raw: ts.Type, prefix: string, depth: number, seen: Set<ts.Type>, out: string[]) => {
    const t = resolved(raw);
    if (depth > MAX_DEPTH) throw new Error(`trust floor scan: ${prefix} nests deeper than ${MAX_DEPTH}; raise MAX_DEPTH`);
    if (seen.has(t)) return;
    const next = new Set(seen).add(t);
    for (const part of t.isUnion() || t.isIntersection() ? t.types : [t]) {
      if (!(part.flags & ts.TypeFlags.Object)) continue;
      const sym = part.getSymbol();
      if (sym && SKIP.test(sym.name)) continue;
      // An array's elements are walked as `<path>[]`, an index signature's values as `<path>[*]`: the server raises
      // neither, so a floor found there must be classified as not filtered (or the read changed).
      if (checker.isArrayType(part) || checker.isTupleType(part)) {
        for (const el of checker.getTypeArguments(part as ts.TypeReference)) {
          if (isTier(resolved(el))) out.push(`${prefix}[]`); else walk(checker.getNonNullableType(el), `${prefix}[]`, depth + 1, next, out);
        }
        continue;
      }
      for (const kind of [ts.IndexKind.String, ts.IndexKind.Number]) {
        const index = checker.getIndexTypeOfType(part, kind);
        if (!index) continue;
        if (isTier(resolved(index))) out.push(`${prefix}[*]`); else walk(checker.getNonNullableType(index), `${prefix}[*]`, depth + 1, next, out);
      }
      for (const p of checker.getPropertiesOfType(part)) {
        // A mapped type's property (Record<'minTrust', TrustTier>) has no declaration: its type is read from the symbol.
        const decl = p.valueDeclaration ?? p.declarations?.[0];
        const pt = resolved(decl ? checker.getTypeOfSymbolAtLocation(p, decl) : checker.getTypeOfSymbol(p));
        if (isTier(pt)) { out.push(`${prefix}.${p.name}`); continue; }
        walk(checker.getNonNullableType(pt), `${prefix}.${p.name}${optional(p, decl, pt) ? '?' : ''}`, depth + 1, next, out);
      }
    }
  };
  const result: Record<string, string[]> = {};
  for (const member of [...members].sort()) {
    const prop = engine.getProperty(member);
    if (!prop) continue;
    const found: string[] = [];
    // Every overload: a floor any one of them takes is a floor the member reads.
    for (const sig of checker.getTypeOfSymbolAtLocation(prop, iface).getCallSignatures()) {
      sig.getParameters().forEach((p, i) => {
        const decl = p.valueDeclaration;
        const pt = resolved(checker.getTypeOfSymbolAtLocation(p, iface!));
        if (isTier(pt)) { found.push(`${i}`); return; }
        walk(checker.getNonNullableType(pt), `${i}${optional(p, decl, pt) ? '?' : ''}`, 0, new Set(), found);
      });
    }
    if (found.length) result[member] = [...new Set(found)].sort();
  }
  return result;
}
