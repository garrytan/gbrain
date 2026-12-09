/** Downward-only, hash-bound owner for reviewed module-size ratchets. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { entryObject, requiredNumber, requiredString, resolveManifest, rowLines, writeOwnedBaseline, writerFailure } from './lib/scoped-owned-write.ts';

const ROOT = process.env.GBRAIN_GUARD_ROOT ?? join(import.meta.dir, '..');
const BASELINE = 'scripts/module-size-limits.tsv';

try {
  const manifestFile = resolveManifest(ROOT, ['--write-owned-manifest', process.argv[2]]);
  if (!manifestFile) throw new Error('owned writer refused: manifest is required');
  writeOwnedBaseline(ROOT, manifestFile, 'check-module-size', BASELINE, (text, entries) => {
    const lines = rowLines(text);
    const changed = new Set<number>();
    for (let index = 0; index < entries.length; index++) {
      const entry = entryObject(entries[index], index);
      const path = requiredString(entry, index, 'path');
      const oldRow = requiredString(entry, index, 'oldRow');
      const before = requiredNumber(entry, index, 'before');
      const after = requiredNumber(entry, index, 'after');
      const sourceMove = requiredString(entry, index, 'sourceMove');
      requiredString(entry, index, 'reason');
      if (!sourceMove || after >= before) throw new Error(`owned writer refused: entries[${index}] must lower a ceiling`);
      const measured = readFileSync(join(ROOT, path), 'utf8').split('\n').length - 1;
      if (measured !== after) throw new Error(`owned writer refused: ${path} measures ${measured}, not approved target ${after}`);
      const lineIndex = lines.indexOf(oldRow);
      const cols = oldRow.split('\t');
      if (lineIndex < 0 || changed.has(lineIndex) || cols.length !== 4 || cols[0] !== path || cols[1] !== String(before) || cols[2] !== 'ratchet') throw new Error(`owned writer refused: stale size row for ${path}`);
      changed.add(lineIndex);
      lines[lineIndex] = [path, String(after), 'ratchet', cols[3]].join('\t');
    }
    return lines.join('\n');
  });
} catch (error) {
  writerFailure(error);
}
