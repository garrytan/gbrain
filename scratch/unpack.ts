import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const [file, to] = process.argv.slice(2) as [string, string];
const dir = join(import.meta.dir, '..', 'test', 'fixtures', 'old-rust-brains');
const brain = JSON.parse(readFileSync(join(dir, 'brains.json'), 'utf8')).find((b: { file: string }) => b.file === file);
const data = gunzipSync(readFileSync(join(dir, file)));
if (brain.kind === 'backup') writeFileSync(to, data);
else {
  mkdirSync(to);
  writeFileSync(join(to, 'records.redb'), data);
  writeFileSync(join(to, 'FORMAT'), JSON.stringify(brain.FORMAT));
}
