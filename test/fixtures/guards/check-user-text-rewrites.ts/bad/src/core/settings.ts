import { readFileSync, writeFileSync } from 'node:fs';

export function addLine(path: string, line: string): void {
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, `${text}\n${line}\n`);
}
