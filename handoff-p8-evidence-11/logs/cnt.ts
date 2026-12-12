import { readFileSync } from 'node:fs';
const src = readFileSync('/var/tmp/p8/wt/test/canonical-writer-inventory.test.ts','utf8');
const m = src.match(/const method = '([^']+)'/)![1];
const pattern = new RegExp(`\\.(?:${m})\\s*(?:\\?\\.)?\\s*\\(|\\b(?:INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|TRUNCATE)\\s+(?:pages|tags|slug_aliases|page_aliases|facts|takes|timeline_entries|sources)\\b`, 'gi');
for (const f of process.argv.slice(2)) { const b = readFileSync(f,'utf8'); console.log(f, [...b.matchAll(pattern)].length + [...b.matchAll(/(?<!function\s+)(?<![.\w])importFromContent\s*\(/g)].length); }
