import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPaymentBrowser, OUT } from '../scripts/build-payment-browser.ts';

test('the committed browser program is what its source builds', async () => {
  expect(readFileSync(OUT, 'utf8')).toBe(await buildPaymentBrowser());
});

test('the browser program never asks for a trial click, which Aside carries out as a real one', () => {
  // test-reads-source-ok[structural]: a trial click presses the button for real only in Aside itself, which no test here can run.
  expect(readFileSync(join(import.meta.dir, '../src/core/payments/browser-program.ts'), 'utf8')).not.toMatch(/trial:\s*true/);
});
