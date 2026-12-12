import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scanTree } from './checker.ts';
const root = process.argv[2];
const hits = scanTree(root);
const out: string[] = [];
for (const h of hits) {
  const lines = readFileSync(join(root, h.path), 'utf8').split('\n');
  for (const l of [...new Set(h.lines)]) {
    const t = lines[l - 1].trim();
    const ctxOnly = /\bctx\??\.remote\b/.test(t);
    out.push([h.path, h.unit, h.count, l, h.codeLines.includes(l) ? 'code' : 'comment', ctxOnly ? 'ctx' : 'other', t.slice(0, 220)].join('\t'));
  }
}
console.log(out.join('\n'));
