import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const keys = readFileSync(new URL('../rust/crates/gbrain-store/src/keys.rs', import.meta.url), 'utf8');
test('every top-level native prefix has a unique byte', () => {
  const rows = [...keys.matchAll(/^pub const (\w+): u8 = b'(.)';/gm)].filter(([_, name]) => !name.startsWith('TELEMETRY_') && !name.startsWith('KW_'));
  const bytes = rows.map(([, , byte]) => byte);
  expect(new Set(bytes).size).toBe(bytes.length);
  expect(rows.find(([, name]) => name === 'PEOPLE_PROMOTION_RECEIPT')?.[2]).toBe('4');
});
test('receipt registration leaves every existing native key encoding byte-unchanged', () => {
  // Pin existing definitions, not a second implementation of the builders.
  const baseline = Bun.spawnSync(['git', 'show', '94dcc3ef4b50aeb38db49f2d4e3f23918035f996:rust/crates/gbrain-store/src/keys.rs']);
  expect(baseline.exitCode).toBe(0);
  expect(keys.startsWith(baseline.stdout.toString())).toBe(true);
});
