// Shared helpers for the part cut tool. Runs with bun; parses TypeScript with the repo's typescript package.
import ts from '/var/tmp/p6/rmain/node_modules/typescript/lib/typescript.js';
import { readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

export { ts };
export const REPO = '/code/garrytan/gbrain';

const showCache = new Map<string, string | null>();
export function show(rev: string, path: string): string | null {
  const k = rev + ':' + path;
  if (showCache.has(k)) return showCache.get(k)!;
  const r = Bun.spawnSync(['git', '-C', REPO, 'show', `${rev}:${path}`], { stdout: 'pipe', stderr: 'pipe' });
  const v = r.exitCode === 0 ? r.stdout.toString() : null;
  showCache.set(k, v);
  return v;
}

export function lsTree(rev: string): Set<string> {
  const r = Bun.spawnSync(['git', '-C', REPO, 'ls-tree', '-r', '--name-only', rev], { stdout: 'pipe' });
  return new Set(r.stdout.toString().split('\n').filter(Boolean));
}

export function parse(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

export function resolveModule(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  let p = normalize(join(dirname(fromFile), spec));
  if (!/\.(ts|tsx|js|mjs|json)$/.test(p)) p += '.ts';
  return p.replace(/\.js$/, '.ts');
}

/** Names a module exports (declarations, export lists, re-exports by name). */
export function exportsOf(path: string, text: string | null): Set<string> {
  const out = new Set<string>();
  if (text == null) return out;
  const sf = parse(path, text);
  for (const st of sf.statements) {
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    const exported = !!mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isExportDeclaration(st)) {
      if (st.exportClause && ts.isNamedExports(st.exportClause)) for (const e of st.exportClause.elements) out.add(e.name.text);
      continue;
    }
    if (!exported) continue;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) out.add(d.name.text);
    } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st) || ts.isModuleDeclaration(st)) && st.name) {
      out.add((st.name as ts.Identifier).text);
    }
  }
  return out;
}

export function readJson<T>(p: string): T { return JSON.parse(readFileSync(p, 'utf8')) as T; }
