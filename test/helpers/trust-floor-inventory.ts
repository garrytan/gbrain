/**
 * The trust floors a remote caller can name in the arguments of the typed reads it reaches over the served wire, read
 * from the BrainEngine types (test/rust-served-trust-floor-inventory.test.ts pins served/remote-trust-floor.ts
 * TRUST_FLOOR_PATHS to it). A floor is any parameter or property whose type is a trust tier (trust/tier.ts TrustTier,
 * optionally undefined). A path is `<argument index>` then each property name down to the floor, joined by `.`; a part
 * that may be left out (an optional parameter or property) ends in `?`, and the floor itself carries no mark.
 */
import ts from 'typescript';
import { join } from 'node:path';

const TIER_PROBE = ['user_confirmed', 'external_untrusted'];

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
    const values = new Set(parts.map(p => (p as ts.StringLiteralType).value));
    return TIER_PROBE.every(v => values.has(v));
  };
  const optional = (sym: ts.Symbol, decl: ts.Declaration | undefined, t: ts.Type): boolean =>
    (sym.flags & ts.SymbolFlags.Optional) !== 0 || (!!decl && ts.isParameter(decl) && (!!decl.questionToken || !!decl.initializer))
    || (t.isUnion() && t.types.some(p => p.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
  const SKIP = /^(Array|ReadonlyArray|Date|Promise|Map|Set|ReadonlyMap|ReadonlySet|Function|Uint8Array|Buffer)$/;
  const walk = (t: ts.Type, prefix: string, depth: number, seen: Set<ts.Type>, out: string[]) => {
    if (depth > 4 || seen.has(t)) return;
    const next = new Set(seen).add(t);
    for (const part of t.isUnion() || t.isIntersection() ? t.types : [t]) {
      if (!(part.flags & ts.TypeFlags.Object)) continue;
      const sym = part.getSymbol();
      if (sym && SKIP.test(sym.name)) continue;
      for (const p of checker.getPropertiesOfType(part)) {
        const decl = p.valueDeclaration ?? p.declarations?.[0];
        if (!decl) continue;
        const pt = checker.getTypeOfSymbolAtLocation(p, decl);
        if (isTier(pt)) { out.push(`${prefix}.${p.name}`); continue; }
        walk(checker.getNonNullableType(pt), `${prefix}.${p.name}${optional(p, decl, pt) ? '?' : ''}`, depth + 1, next, out);
      }
    }
  };
  const result: Record<string, string[]> = {};
  for (const member of [...members].sort()) {
    const prop = engine.getProperty(member);
    if (!prop) continue;
    const sig = checker.getTypeOfSymbolAtLocation(prop, iface).getCallSignatures()[0];
    if (!sig) continue;
    const found: string[] = [];
    sig.getParameters().forEach((p, i) => {
      const decl = p.valueDeclaration;
      const pt = checker.getTypeOfSymbolAtLocation(p, iface!);
      if (isTier(pt)) { found.push(`${i}`); return; }
      walk(checker.getNonNullableType(pt), `${i}${optional(p, decl, pt) ? '?' : ''}`, 0, new Set(), found);
    });
    if (found.length) result[member] = [...new Set(found)].sort();
  }
  return result;
}
