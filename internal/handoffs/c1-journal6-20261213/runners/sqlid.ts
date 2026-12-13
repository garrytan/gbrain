import * as m from '/code/wt-c1-journal/src/core/engine-sql/effect-retry.ts';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const base = readFileSync('/var/var/tmp/x'.replace('/var/var/tmp/x', '/var/tmp/evidence/step2/effect-retry.base.ts'), 'utf8');
for (const [name, sql] of Object.entries(m)) {
  if (typeof sql !== 'string') continue;
  const quoted = [`'${sql}'`, '`' + sql + '`'];
  const hit = quoted.some(q => base.includes(q));
  console.log(name, hit ? 'IDENTICAL' : 'MISSING', createHash('sha256').update(sql).digest('hex').slice(0, 16), sql.length);
}
