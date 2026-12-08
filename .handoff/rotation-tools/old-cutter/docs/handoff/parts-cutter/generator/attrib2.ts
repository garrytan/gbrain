// attrib2.ts <workdir> <cut-plan.json> <pr-id> <cut-tree> <tsc-output> <out-tsv>
// Names the missing edge behind each tsc error of one cut. A caller whose merged version is in the cut needs a change
// that is not (forward edge). A caller still at master is broken by a change that is in the cut (compat edge).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { ts, parse, unitsOf, collapseSet, importSpecs } from './units.ts';
const [W, planPath, id, tree, tscOut, outFile] = process.argv.slice(2);
const g = JSON.parse(readFileSync(`${W}/graph.json`, 'utf8'));
const plan = JSON.parse(readFileSync(planPath, 'utf8'));
const pl = JSON.parse(readFileSync(planPath.replace(/cut-plan.json$/, 'placement.json'), 'utf8')).pr_of as Record<string, string>;
const k = plan.prs.indexOf(id);
const inCut = (node: string) => pl[node] !== undefined && plan.prs.indexOf(pl[node]) <= k;
const unitNode = new Map<string, string>(g.unitNode);
const nodeIds = new Set<string>(g.nodes.map((n: { id: string }) => n.id));
const hubs = new Set<string>(g.hubs);
const exists = (p: string) => existsSync(`${tree}/${p}`) || existsSync(`${W}/G/${p}`) || existsSync(`${W}/M/${p}`);
const declB = new Set<string>(g.nodes.filter((n: { id: string; units: string[] }) => n.id.startsWith('B:') && n.units.some(u => { const f = u.split('\u0000')[0]; return f === 'src/core/engine.ts' || f.startsWith('src/core/engine-members/'); })).map((n: { id: string }) => n.id));
const bundleKeys = new Set([...declB].map(i => i.slice(2)));
const hubTop = new Map<string, Map<string, string[]>>();
const hubUnitsByKey = new Map<string, Map<string, string>>();
for (const [kk, nid] of unitNode) {
  const [p, key] = kk.split('\u0000'); const top = key.split(' / ')[0];
  (hubUnitsByKey.get(p) ?? hubUnitsByKey.set(p, new Map()).get(p)!).set(key, nid);
  const m = /^(?:function|class|interface|typealias|enum|module|var):([\w$,]+)$/.exec(top); if (!m) continue;
  for (const nm of m[1].split(',')) { const mp = hubTop.get(p) ?? hubTop.set(p, new Map()).get(p)!; (mp.get(nm) ?? mp.set(nm, []).get(nm)!).push(nid); }
}
// declared-name index over gap files: top-level names (and Type / member for hub containers)
const declIdx = new Map<string, Set<string>>();
const addDecl = (nm: string, nid: string) => (declIdx.get(nm) ?? declIdx.set(nm, new Set()).get(nm)!).add(nid);
for (const n of g.nodes as { id: string }[]) {
  if (!n.id.startsWith('F:')) continue; const p = n.id.slice(2); if (!/\.tsx?$/.test(p)) continue;
  for (const root of [`${W}/G/${p}`, `${W}/M/${p}`]) {
    if (!existsSync(root)) continue;
    const sf = parse(p, readFileSync(root, 'utf8'));
    for (const st of sf.statements) {
      const nm = (st as any).name?.text as string | undefined;
      if (nm && (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st))) addDecl(nm, n.id);
      if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) addDecl(d.name.text, n.id);
    }
  }
}
for (const [kk, nid] of unitNode) {
  const [, key] = kk.split('\u0000'); const segs = key.split(' / ');
  const m = /^(?:function|class|interface|typealias|enum|var):([\w$,]+)$/.exec(segs[0]); if (!m) continue;
  for (const nm of m[1].split(',')) { if (segs.length === 1 || segs[1] === '#shell') addDecl(nm, nid); else addDecl(nm + '.' + segs[1].replace(/#\d+$/, ''), nid); }
}
const providers = new Set(readFileSync(`${W}/providers.txt`, 'utf8').split('\n').filter(Boolean));
const out = new Set<string>(); const unattributed: string[] = [];
const cache = new Map<string, { sf: import('typescript').SourceFile; units?: ReturnType<typeof unitsOf> }>();
const rawLines = readFileSync(tscOut, 'utf8').split('\n'); const entries: [string, string][] = [];
for (const l of rawLines) { if (/^\S.*: error TS\d+:/.test(l)) entries.push([l, '']); else if (entries.length && /^\s/.test(l)) entries[entries.length - 1][1] += '\n' + l; }
for (const [line, elab] of entries) {
  const m = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line); if (!m) continue;
  const [, path, ln, col, code, msg0] = m;
  const elabLines = elab.split('\n').map(x => x.trim()).filter(Boolean);
  const msg = elabLines.length ? elabLines[elabLines.length - 1] : msg0;
  const isGap = nodeIds.has('F:' + path) || hubs.has(path);
  if (!isGap) { unattributed.push(`unchanged ${line}`); continue; }
  let c = cache.get(path);
  if (!c) {
    const t = readFileSync(`${tree}/${path}`, 'utf8'); const sf = parse(path, t); c = { sf };
    if (hubs.has(path)) { const gt = existsSync(`${W}/G/${path}`) ? readFileSync(`${W}/G/${path}`, 'utf8') : ''; const mt = existsSync(`${W}/M/${path}`) ? readFileSync(`${W}/M/${path}`, 'utf8') : ''; c.units = unitsOf(path, t, collapseSet(path, gt, mt)); }
    cache.set(path, c);
  }
  const sf = c.sf; const pos = sf.getPositionOfLineAndCharacter(+ln - 1, +col - 1);
  const quoted0 = [...msg.matchAll(/'([\w$]+)'/g)].map(q => q[1]);
  let node: import('typescript').Node = sf;
  const find = (n: import('typescript').Node): void => { n.forEachChild(ch => { if (ch.getStart() <= pos && pos < ch.getEnd()) { node = ch; find(ch); } }); };
  find(sf);
  let stmt: import('typescript').Node = node;
  while (stmt.parent && !(ts.isStatement(stmt) || ts.isClassElement(stmt) || ts.isTypeElement(stmt) || ts.isPropertyAssignment(stmt))) stmt = stmt.parent;
  // caller node and whether its merged version is in the cut
  let caller = 'F:' + path; let callerMerged: boolean;
  if (c.units) {
    let key = '';
    for (const [kk, u] of c.units.units) if (u.node.getStart() <= pos && pos < u.node.getEnd()) key = kk;
    const nid = hubUnitsByKey.get(path)?.get(key);
    if (!nid) {
      // an error on an import line of a hub file: the units that use the name need the module's unit that exports it
      let imp: import('typescript').Node | undefined = node; while (imp && !ts.isImportDeclaration(imp)) imp = imp.parent;
      let added = 0;
      if (imp && ts.isImportDeclaration(imp)) {
        for (const s of importSpecs(path, [imp as import('typescript').Statement], exists)) {
          if (!quoted0.includes(s.imported)) continue;
          const targets = hubs.has(s.module) ? (hubTop.get(s.module)?.get(s.imported) ?? []) : nodeIds.has('F:' + s.module) ? ['F:' + s.module] : [];
          for (const [uk, u] of c.units.units) {
            if (!new RegExp(`\\b${s.local}\\b`).test(u.node.getText())) continue;
            const un = hubUnitsByKey.get(path)?.get(uk); if (!un || !inCut(un)) continue;
            for (const t of targets) if (!inCut(t)) { out.add(`edge\t${un}\t${t}\tcut ${id}: ${code} ${path}:${ln} import ${s.imported}`); added++; }
          }
        }
      }
      if (!added) unattributed.push(`unchanged-unit ${line}`);
      continue;
    }
    caller = nid; callerMerged = inCut(nid);
  } else callerMerged = inCut(caller);
  const ids = new Set<string>(); const props = new Set<string>(); const nsProps = new Map<string, Set<string>>();
  const visit = (x: import('typescript').Node) => {
    if (ts.isIdentifier(x)) ids.add(x.text);
    if (ts.isPropertyAccessExpression(x)) { props.add(x.name.text); if (ts.isIdentifier(x.expression)) { const s = nsProps.get(x.expression.text) ?? new Set(); s.add(x.name.text); nsProps.set(x.expression.text, s); } }
    if (ts.isStringLiteral(x)) props.add(x.text);
    x.forEachChild(visit);
  };
  visit(stmt);
  if (ts.isImportDeclaration(stmt)) { const s = (stmt.moduleSpecifier as import('typescript').StringLiteral).text; ids.add('__spec__' + s); }
  const nameMsg = /^(TS2339|TS2551|TS2353|TS2741|TS2739|TS2561|TS2305|TS2724|TS2614|TS2459|TS2694)$/.test(code) || /does not exist|is missing|has no exported member|Did you mean/.test(msg);
  const quoted = nameMsg ? [...msg.matchAll(/'([\w$]+)'/g)].map(q => q[1]).filter(q => /^[a-zA-Z_$][\w$]*$/.test(q)) : [];
  const cands = new Set<string>();
  // the innermost call around the error: its callee
  let call: import('typescript').Node | undefined = node;
  while (call && !ts.isCallExpression(call) && !ts.isNewExpression(call) && !ts.isStatement(call) && !ts.isSourceFile(call)) call = call.parent;
  const calleeNames: string[] = [];
  const calleeOf = (c: import('typescript').Node) => { const e = (c as import('typescript').CallExpression).expression; if (ts.isPropertyAccessExpression(e)) calleeNames.push(e.name.text); else if (ts.isIdentifier(e)) calleeNames.push(e.text); };
  if (call && (ts.isCallExpression(call) || ts.isNewExpression(call))) {
    // an argument-type error (TS2345) on a call that is itself an argument: the outer call is the callee whose parameter changed
    const outer = call.parent;
    if (code === 'TS2345' && outer && (ts.isCallExpression(outer) || ts.isNewExpression(outer)) && (outer.arguments ?? []).includes(call as import('typescript').Expression)) calleeOf(outer);
    else calleeOf(call);
  }
  const dq = [...msg.matchAll(/"([\w$]+)"/g)].map(q => q[1]);
  for (const K of [...quoted, ...calleeNames, ...dq]) if (bundleKeys.has(K)) cands.add('B:' + K);
  // a type or function named in the message or called here, declared in a gap file
  const declHits = new Set<string>();
  if (quoted.length >= 2) for (const a of quoted) for (const b of quoted) for (const nid of declIdx.get(b + '.' + a) ?? []) declHits.add(nid);
  for (const nm of [...quoted, ...[...msg.matchAll(/type '([\w$]+)/g)].map(q => q[1]), ...calleeNames]) for (const nid of declIdx.get(nm) ?? []) declHits.add(nid);
  for (const nid of declHits) cands.add(nid);
  // "Property 'x' does not exist on type 'Y'": the unit Y / x in any hub file
  if (quoted.length >= 2) for (const [hp, mp] of hubUnitsByKey) for (const [kk, nid] of mp) { const segs = kk.split(' / '); if (segs.length < 2) continue; const leaf = segs[segs.length - 1].replace(/#\d+$/, ''); const top = segs[0].replace(/^[a-z]+:/, ''); if (quoted.includes(leaf) && quoted.includes(top)) cands.add(nid); }
  // same-file hub units named in the message
  if (c.units) for (const q of [...quoted, ...calleeNames]) for (const [kk, u] of c.units.units) if (u.leaf === q) { const nid = hubUnitsByKey.get(path)?.get(kk); if (nid) cands.add(nid); }
  const focus = new Set<string>([...quoted, ...calleeNames]);
  const imps = importSpecs(path, sf.statements.filter(s => ts.isImportDeclaration(s)), exists);
  const narrow = cands.size > 0 || calleeNames.length > 0;
  for (const s of imps) {
    const hit = focus.has(s.local) || quoted.includes(s.imported) || ids.has('__spec__' + s.spec);
    if (!(hit || (!narrow && ids.has(s.local)))) continue;
    if (hubs.has(s.module)) {
      for (const nid of hubTop.get(s.module)?.get(s.imported) ?? []) cands.add(nid);
      const used = nsProps.get(s.local);
      if (used) for (const X of used) for (const nid of hubTop.get(s.module)?.get(X) ?? []) cands.add(nid);
      for (const q of quoted) for (const nid of hubTop.get(s.module)?.get(q) ?? []) cands.add(nid);
    } else if (nodeIds.has('F:' + s.module)) cands.add('F:' + s.module);
  }
  if (!cands.size) {
    let fn: import('typescript').Node | undefined = stmt;
    while (fn && !(ts.isFunctionLike(fn) && (fn as any).body)) fn = fn.parent;
    if (fn) { const pr = new Set<string>(); const v = (x: import('typescript').Node) => { if (ts.isPropertyAccessExpression(x) && bundleKeys.has(x.name.text)) pr.add(x.name.text); x.forEachChild(v); }; v(fn);
      for (const K of pr) cands.add('B:' + K); }
  }
  const relevant = [...cands].filter(t => t !== caller && ((callerMerged && !inCut(t)) || (!callerMerged && inCut(t))));
  if (relevant.length > 6) { unattributed.push(`broad(${relevant.length}) ${callerMerged ? 'merged' : 'master'} ${caller} ${line}`); continue; }
  let n = 0;
  for (const t of cands) {
    if (t === caller) continue;
    if (callerMerged && !inCut(t)) { out.add(`edge\t${caller}\t${t}\tcut ${id}: ${code} ${path}:${ln}`); n++; }
    if (!callerMerged && inCut(t)) { out.add(`edge\t${t}\t${caller}\tcompat ${id}: ${code} ${path}:${ln}`); n++; }
  }
  if (!n) {
    let scope: import('typescript').Node = stmt;
    if (c.units) { for (const [, u] of c.units.units) if (u.node.getStart() <= pos && pos < u.node.getEnd()) scope = u.node; }
    else { let f: import('typescript').Node | undefined = stmt; while (f && f.parent && !ts.isSourceFile(f.parent)) f = f.parent; if (f) scope = f; }
    const used = new Set<string>(); const v2 = (x: import('typescript').Node) => { if (ts.isIdentifier(x)) used.add(x.text); x.forEachChild(v2); }; v2(scope);
    const fb = new Set<string>();
    for (const s of imps) {
      if (!used.has(s.local)) continue;
      const ts_ = hubs.has(s.module) ? (hubTop.get(s.module)?.get(s.imported) ?? []) : (nodeIds.has('F:' + s.module) && providers.has(s.module) ? ['F:' + s.module] : []);
      for (const t of ts_) if (t !== caller && ((callerMerged && !inCut(t)) || (!callerMerged && inCut(t)))) fb.add(t);
    }
    if (fb.size && fb.size <= 6) for (const t of fb) { out.add(callerMerged ? `edge\t${caller}\t${t}\tcut ${id}: ${code} ${path}:${ln} (scope)` : `edge\t${t}\t${caller}\tcompat ${id}: ${code} ${path}:${ln} (scope)`); n++; }
  }
  if (!n) unattributed.push(`${callerMerged ? 'merged' : 'master'} ${caller} ${line}`);
}
writeFileSync(outFile, [...out].join('\n') + (out.size ? '\n' : ''));
writeFileSync(outFile + '.unattributed', unattributed.join('\n') + '\n');
console.log(`${id}: edges ${out.size}, unattributed ${unattributed.length}`);
