/**
 * Lets a test file record why it skips: its prerequisite (the Rust addon, an
 * OpenClaw CLI) is missing here. scripts/stress/run.ts sets
 * GBRAIN_TEST_SKIP_MARKER_DIR for each iteration and reads the record back:
 * a PostgreSQL arm that never connected is excused only when the file itself
 * says it skipped for the prerequisite its owning receipt lane supplies, not
 * whenever the JUnit report shows bare skips (a bad DATABASE_URL or a pooler
 * that is down skips the same way). Outside test:stress the call does nothing.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** The file the runner reads, one `<GBRAIN_TEST_REQUIRE_* name>\t<absolute test file>` line per skip. */
export const PREREQUISITE_SKIP_FILE = 'prerequisite-skips.txt';

/** Records that `testFile` (pass `import.meta.path`) skips because the prerequisite `requireVar` guards is missing. The record
 *  excuses the whole file, so call it only where that prerequisite gates every test: a file with tests that need only the
 *  database must not, since those tests either run or rightly fail the never-connected check. */
export function notePrerequisiteSkip(requireVar: string, testFile: string): void {
  const dir = process.env.GBRAIN_TEST_SKIP_MARKER_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, PREREQUISITE_SKIP_FILE), `${requireVar}\t${testFile}\n`);
}
