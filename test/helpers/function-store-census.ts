/** Lightweight declaration-only factory census; no Program, typecheck, runtime imports or Store-name convention. */
import ts from 'typescript';
import { dirname, normalize, join } from 'node:path';

export type SourceReader = (path: string) => string | null;
type Located = { path: string; node: ts.Node };

export function functionStoreFactories(read: SourceReader, enginePath = 'src/core/engine.ts', root = 'BrainEngine'): string[] {
  const parsed = new Map<string, ts.SourceFile>();
  function source(path: string): ts.SourceFile {
    let file = parsed.get(path);
    if (!file) {
      const text = read(path);
      if (text === null) throw new Error(`factory census: missing declaration ${path}`);
      file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
      parsed.set(path, file);
    }
    return file;
  }
  function locate(path: string, name: string): Located | null {
    for (const node of source(path).statements) {
      if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === name) return { path, node };
      if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || !node.moduleSpecifier.text.startsWith('.')) continue;
      const bindings = node.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      const imported = bindings.elements.find(e => e.name.text === name);
      if (!imported) continue;
      const target = normalize(join(dirname(path), node.moduleSpecifier.text));
      return locate(/\.tsx?$/.test(target) ? target : `${target}.ts`, imported.propertyName?.text ?? name);
    }
    return null; // external/native/builtin data types are not application Store interfaces
  }
  function resolved(path: string, node: ts.TypeNode, seen: Set<string>): Located[] {
    if (ts.isParenthesizedTypeNode(node)) return resolved(path, node.type, seen);
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) return node.types.flatMap(t => resolved(path, t, new Set(seen)));
    if (!ts.isTypeReferenceNode(node)) return [{ path, node }];
    if (node.typeName.getText() === 'Promise' || node.typeName.getText() === 'PromiseLike') {
      return node.typeArguments?.[0] ? resolved(path, node.typeArguments[0], seen) : [];
    }
    const key = `${path}:${node.typeName.getText()}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const found = locate(path, node.typeName.getText());
    if (!found) return [];
    return ts.isTypeAliasDeclaration(found.node) ? resolved(found.path, found.node.type, seen) : [found];
  }
  function members(found: Located, seen = new Set<string>()): Located[] {
    const { path, node } = found;
    if (ts.isTypeAliasDeclaration(node)) return resolved(path, node.type, seen).flatMap(t => members(t, new Set(seen)));
    if (!ts.isInterfaceDeclaration(node) && !ts.isTypeLiteralNode(node)) return [];
    const key = `${path}:${node.pos}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const own: Located[] = [...node.members].map(node => ({ path, node }));
    if (!ts.isInterfaceDeclaration(node)) return own;
    for (const clause of node.heritageClauses ?? []) for (const base of clause.types) {
      const parent = locate(path, base.expression.getText());
      if (!parent) throw new Error(`factory census: unresolved base ${path}:${base.expression.getText()}`);
      own.push(...members(parent, new Set(seen)));
    }
    return own;
  }
  function isCallable(path: string, node: ts.Node): boolean {
    if (ts.isMethodSignature(node) || ts.isCallSignatureDeclaration(node) || ts.isFunctionTypeNode(node)) return true;
    if (ts.isPropertySignature(node) && node.type) return resolved(path, node.type, new Set()).some(t => isCallable(t.path, t.node));
    return false;
  }
  function returnsFunctions(path: string, node: ts.Node): boolean {
    if (ts.isPropertySignature(node) && node.type) return resolved(path, node.type, new Set()).some(t => returnsFunctions(t.path, t.node));
    if (!ts.isMethodSignature(node) && !ts.isFunctionTypeNode(node) && !ts.isCallSignatureDeclaration(node)) return false;
    return !!node.type && resolved(path, node.type, new Set()).some(t => members(t).some(m => isCallable(m.path, m.node)));
  }
  const declaration = locate(enginePath, root);
  if (!declaration) throw new Error(`factory census: missing ${root}`);
  return [...new Set(members(declaration).filter(m => returnsFunctions(m.path, m.node)).map(m => {
    const name = (m.node as ts.MethodSignature).name;
    if (!name || (!ts.isIdentifier(name) && !ts.isStringLiteral(name))) throw new Error('factory census: unsupported computed factory name');
    return name.text;
  }))].sort();
}

/** Inspect every descriptor in the prototype chain without invoking getters (enumerability is irrelevant). */
export function callableStoreMethods(value: object): string[] {
  const names = new Set<string>();
  for (let at = value; at && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
    for (const key of Object.getOwnPropertyNames(at)) {
      if (key !== 'constructor' && typeof Object.getOwnPropertyDescriptor(at, key)?.value === 'function') names.add(key);
    }
  }
  return [...names].sort();
}
