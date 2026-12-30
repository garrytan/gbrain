#!/usr/bin/env bun
/**
 * Bundles src/core/payments/browser-program.ts, which runs in the browser and not in GBrain, into one text that GBrain
 * can send there. `test/payments-browser-program.test.ts` fails when the committed text is not what this writes.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
export const OUT = join(ROOT, 'src/core/payments/browser-program.generated.ts');

export async function buildPaymentBrowser(): Promise<string> {
  const built = await Bun.build({ entrypoints: [join(ROOT, 'src/core/payments/browser-program.ts')], target: 'browser', format: 'iife', minify: true });
  if (!built.success) throw new Error(built.logs.map(String).join('\n'));
  const text = (await built.outputs[0]!.text()).trim();
  return `// Written by \`bun run build:payment-browser\` from browser-program.ts. Do not edit.\nexport const BROWSER_PROGRAM = ${JSON.stringify(text)};\n`;
}

if (import.meta.main) writeFileSync(OUT, await buildPaymentBrowser());
