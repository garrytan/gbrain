/**
 * GST-3747: the CLI and a real serve --http agree on personal sources: pat's and the owner's --as previews.
 *
 * 1. Protects: `gbrain <read> --as pat-example` reads pat's personal source and the shared one and never another member's,
 *    over get (named and unnamed), search, query, find and --source __all__; `--as` the owner reads every source.
 * 2. Fails when: --as shows pat a personal source pat's key does not read (or hides one it does), or --as the owner hides a source.
 * 3. Existing coverage: test/access-member-personal-sources.test.ts (in-process dispatch, PGLite and Postgres),
 *    test/access-as.serial.test.ts (--as readers and privacy). The three access-member-personal-sources*.serial files
 *    split one suite so each stays well under the serial runner's per-file cap (GST-3002).
 * 4. Real seams: src/cli.ts as subprocesses on a keyless repo-less PGLite brain set up with the documented commands
 *    (test/helpers/personal-sources-cli.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { OWNER_MEMBER, PERSONAL_KEYS, readingExactly } from './helpers/personal-sources-fixture.ts';
import { personalSourcesBrain, type PersonalSourcesBrain } from './helpers/personal-sources-cli.ts';

let brain: PersonalSourcesBrain;

beforeAll(async () => { brain = await personalSourcesBrain({ tokens: false }); }, 300_000);
afterAll(() => brain?.cleanup());

describe('--as previews personal sources the way member keys read them (repo-less PGLite)', () => {
  test('--as pat-example reads its own personal source and never another member\'s', async () => {
    expect(await brain.previewSeenBy('pat-example')).toEqual(readingExactly(['pat', 'team']));
  }, 300_000);

  test('--as the owner reads everything', async () => {
    expect(await brain.previewSeenBy(OWNER_MEMBER)).toEqual(readingExactly(PERSONAL_KEYS));
  }, 300_000);
});
