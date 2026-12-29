/**
 * #14544: sync held pages as different from their file while `repair file-drift` read the same pages as equal, and neither
 * said what sync had read as different, so the cause could not be found from a report.
 *
 * Protects:
 * - a `file_drift` hold names the parts of the page that differ (names only, never their text), in its message and its record;
 * - a run that only compares prints no apply command (the one it printed was refused for its missing `--prefer`), and names
 *   the command that previews the release of the pages that agree.
 * PGLite always; Postgres too when DATABASE_URL is set. Only a Git checkout has these holds, so there is no repo-less arm.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const note = (title: string, body: string) => `---\ntype: concept\ntitle: ${title}\nsource_label: plain-value\n---\n\n${body}\n`;
const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const logger = { info() {}, warn() {}, error() {} };
const coordinated = (engine: BrainEngine, sql: string) =>
  engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(sql), TEST_WRITE_ATTRIBUTION));
const hold = async (engine: BrainEngine) => {
  const rows = await engine.executeRaw<{ r: { message: string; meta: { differs?: string[] } } }>("SELECT completed_keys->0 AS r FROM op_checkpoints WHERE op='sync-hold'");
  expect(rows).toHaveLength(1);
  return rows[0]!.r;
};
const compare = async (engine: BrainEngine, prefer?: 'file') => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () =>
  (await repairRunner(engine, { apply: false, logger })).run('file-drift', await resolveRepairScope(engine, 'default'),
    { explicit: true, sourceFlag: 'default', held: true, side: 'unknown', ...(prefer ? { prefer } : {}) }));

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const setup = ({ root }: { root: string }) => {
    mkdirSync(join(root, 'notes'), { recursive: true }); git(root, 'init', '-q');
    writeFileSync(join(root, 'notes/n0.md'), note('n0', 'The committed body.')); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'notes');
  };
  /** A page with no import record whose title and text moved in the database, and a new commit of its file. */
  const held = async (engine: BrainEngine, root: string) => {
    expect((await performManagedSync(engine, OPTS)).status).toBe('first_sync');
    await coordinated(engine, "DELETE FROM op_checkpoints WHERE op='sync-import-provenance'");
    await coordinated(engine, "UPDATE pages SET title='Secret words', compiled_truth='A database-only body.', knowledge_revision=gen_random_uuid(), revision_write_request_id=NULL WHERE source_id='default' AND slug='notes/n0'");
    writeFileSync(join(root, 'notes/n0.md'), note('n0', 'The next committed body.')); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'next');
    await performManagedSync(engine, OPTS);
    return hold(engine);
  };

  test(`#14544 [${backend}]: a held file names what differs, without its text`, () => managedBrain(async ({ engine, root }) => {
    const { message, meta } = await held(engine, root);
    expect(meta.differs).toEqual(['title', 'body']);
    expect(message).toContain('Sync read a difference in: title, body.');
    expect(message).not.toMatch(/Secret words|database-only/);
  }, { databaseUrl, setup }), 180_000);

  test(`#14544 [${backend}]: a comparison prints no apply command, and names the preview for the pages that agree`, () => managedBrain(async ({ engine, root }) => {
    await held(engine, root);
    await coordinated(engine, "UPDATE pages SET title='n0', compiled_truth='The next committed body.' WHERE source_id='default' AND slug='notes/n0'");
    const compared = await compare(engine);
    expect(compared.listing?.map(row => row.class)).toEqual(['release_hold']);
    expect(compared).not.toHaveProperty('apply_command');
    expect(JSON.stringify(compared.details)).toContain('Preview their release: gbrain repair file-drift --source default --held --side unknown --prefer file');
    const preview = await compare(engine, 'file');
    expect(preview.listing?.map(row => row.class)).toEqual(['release_hold']);
    expect(preview.apply_command).toContain('--prefer file --apply --expect ');
  }, { databaseUrl, setup }), 180_000);
}
