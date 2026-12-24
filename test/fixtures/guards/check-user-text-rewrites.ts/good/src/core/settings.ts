declare function openUserFile(path: string): { text: string; write(text: string): void };

export function addLine(path: string, line: string): void {
  const file = openUserFile(path);
  file.write(`${file.text}\n${line}\n`);
}
