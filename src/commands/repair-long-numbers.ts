/** The CLI side of `gbrain repair long-numbers`: its ledger and the full list of a preview, in <gbrain home>/repair/long-numbers/ (0700, files 0600). */
import { chmodSync, writeFileSync } from 'node:fs';
import type { LongNumbersFiles, LongNumbersLine } from '../core/repair/long-numbers.ts';
import { privateDir, repairLedger } from './repair-private-labels.ts';

export function longNumbersFiles(brainId: string): LongNumbersFiles {
  const ledger = repairLedger<LongNumbersLine>('long-numbers', brainId), path = ledger.path.replace(/\.jsonl$/, '.preview.tsv');
  return { ledger, list(rows) {
    privateDir(path);
    const cell = (text: string) => text.replace(/[\t\r\n]/g, ' ');
    writeFileSync(path, [['source', 'page', 'field', 'stored', 'number', 'what happens', 'found in'], ...rows].map(row => row.map(cell).join('\t') + '\n').join(''), { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  } };
}
