/**
 * One import process for the kill tests: `bun pg17-import-child.ts <bundle> <finish-file> [<event> <count>]`, with the
 * source in GBRAIN_TEST_PG17_URL. It starts or resumes, follows the source until the finish file exists, then finishes.
 * It prints `started` once it holds the bundle and `following` once the base copy is done.
 * With an event it sends itself SIGKILL the count-th time the reader reports it.
 */
import { existsSync } from 'node:fs';
import { ImportBundle } from '../../src/core/pg-import/import-bundle.ts';
import { Pg17SourceReader } from '../../src/core/pg-import/pg17-source-reader.ts';

const [bundlePath, finishFile, killAt, count = '1'] = process.argv.slice(2);
let left = Number(count);
const bundle = ImportBundle.open(bundlePath!);
console.log('started');
const reader = await Pg17SourceReader.open(process.env.GBRAIN_TEST_PG17_URL!, bundle, {
  batchRows: 20,
  onEvent: event => { if (event.kind === killAt && --left === 0) process.kill(process.pid, 'SIGKILL'); },
});
if ((await bundle.state())!.phase !== 'complete') {
  await reader.copyBase();
  console.log('following');
  for (;;) {
    const last = existsSync(finishFile!);
    await reader.catchUp();
    if (last) break;
    await Bun.sleep(20);
  }
}
await reader.finish();
await reader.close();
bundle.close();
