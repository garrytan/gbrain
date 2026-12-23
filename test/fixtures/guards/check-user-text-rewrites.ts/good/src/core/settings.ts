import { openUserFile } from './user-file.ts';

export function addLine(path: string, line: string): void {
  const file = openUserFile(path);
  file.write(`${file.text}\n${line}\n`);
}
