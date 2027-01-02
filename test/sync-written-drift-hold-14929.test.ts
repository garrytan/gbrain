/**
 * #14929 (comment): a page sync held as `file_drift`, whose file then went back to its last import (`git revert`), was
 * written again. The hold went on naming the revision it was written at, so every later sync read the whole source
 * again, and a page `gbrain repair file-drift --prefer file` had made equal to its file stayed held.
 *
 * - The repaired page is released by the next sync, and the sync after it is idle.
 * - A page that still differs is held at its current revision, and the sync after it is idle.
 * - Sync never puts the file's text over the page, also not when the page has the text of an older commit of the file.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { readPassRow } from '../src/core/persistence/sync-pass-row.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const SLUG = 'notes/plan', FILE = `${SLUG}.md`;
const FIRST = 'The plan as first committed.', IMPORTED = 'The plan sync last imported.', LATER = 'A later commit of the plan.', EDIT = 'The plan as edited in the database.';
const markdown = (body: string) => `---\ntype: concept\ntitle: Plan\n---\n\n${body}\n`;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (root: string, body: string) => { writeFileSync(join(root, FILE), markdown(body)); git(root, 'add', '-A'); git(root, 'commit', '-qm', body); };

/** One sync, then: was it idle, the page's text, and the revision its hold names against the page's own. */
async function sync({ engine }: ManagedBrain) {
  await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
  const [page] = await engine.executeRaw<{ body: string; revision: string; incarnation: string }>(
    `SELECT p.compiled_truth AS body, p.knowledge_revision::text AS revision, s.incarnation::text AS incarnation FROM pages p JOIN sources s ON s.id = p.source_id
      WHERE p.source_id = 'default' AND p.slug = $1`, [SLUG]);
  const holds = await engine.executeRaw<{ code: string; revision: string }>(
    `SELECT completed_keys->0->>'code' AS code, completed_keys->0->'meta'->>'page_revision' AS revision FROM op_checkpoints WHERE op = 'sync-hold'`);
  const pass = await readPassRow(engine, 'default', page!.incarnation);
  return { idle: pass!.value.telemetry.kind === 'idle', body: page!.body, holds: holds.map(hold => ({ code: hold.code, current: hold.revision === page!.revision })) };
}

async function edit({ engine, ctx }: ManagedBrain, body: string) {
  const requestId = randomUUID(), snapshot = (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!;
  await submitPageMutation(ctx, { operation: 'put_page', params: { slug: SLUG, request_id: requestId, expected_revision: snapshot.revision, content: markdown(body) } });
  await waitFor(async () => (await engine.executeRaw<{ state: string }>('SELECT state FROM persistence_requests WHERE request_id = $1::uuid', [requestId]))[0]?.state === 'committed',
    { timeoutMs: 20_000, label: 'the edit commits' });
}

const HELD = [{ code: 'file_drift', current: true }];

for (const backend of testBackends()) {
  /** The page edited in the database and held against a later commit, which is then reverted. */
  const heldThenReverted = (run: (brain: ManagedBrain) => Promise<void>) => managedBrain(async brain => {
    const { engine, root } = brain;
    await engine.setConfig('sync.write_through', 'false');
    await sync(brain);
    commit(root, IMPORTED);
    expect(await sync(brain)).toMatchObject({ body: IMPORTED, holds: [] });
    await edit(brain, EDIT);
    commit(root, LATER);
    expect(await sync(brain)).toMatchObject({ body: EDIT, holds: HELD });
    git(root, 'revert', '--no-edit', 'HEAD');
    await sync(brain);
    expect(await sync(brain)).toEqual({ idle: true, body: EDIT, holds: HELD });
    await run(brain);
  }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined,
    setup: ({ root }) => { mkdirSync(join(root, 'notes')); git(root, 'init', '-q'); commit(root, FIRST); } });

  describe(`#14929 a held page written after its file went back (${backend})`, () => {
    test('a repair that made it equal to the file releases it, and the sync after is idle', () => heldThenReverted(async brain => {
      const { engine } = brain;
      const logger = { info() {}, warn() {}, error() {} };
      const repair = async (expected?: string) => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () =>
        (await repairRunner(engine, { apply: expected !== undefined, logger })).run('file-drift', await resolveRepairScope(engine, 'default'),
          { explicit: true, sourceFlag: 'default', slugs: [SLUG], prefer: 'file', ...(expected ? { expect: expected } : {}) }));
      expect((await repair((await repair()).preview_hash!)).outcomes).toEqual({ repaired: 1 });
      await settleManagedGitEffects(engine);
      expect(await sync(brain)).toMatchObject({ body: IMPORTED, holds: [] });
      expect(await sync(brain)).toEqual({ idle: true, body: IMPORTED, holds: [] });
    }), 180_000);

    test('one that still differs is held at its current revision, and the sync after is idle', () => heldThenReverted(async brain => {
      await edit(brain, 'The plan edited once more.');
      expect(await sync(brain)).toMatchObject({ body: 'The plan edited once more.', holds: HELD });
      expect(await sync(brain)).toEqual({ idle: true, body: 'The plan edited once more.', holds: HELD });
    }), 180_000);

    test('one that has the text of an older commit keeps that text', () => heldThenReverted(async brain => {
      await brain.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
        `UPDATE pages SET compiled_truth = $2, frontmatter = frontmatter - 'trust_tier', knowledge_revision = gen_random_uuid(), revision_write_request_id = NULL
          WHERE source_id = 'default' AND slug = $1`, [SLUG, FIRST]), TEST_WRITE_ATTRIBUTION));
      expect(await sync(brain)).toMatchObject({ body: FIRST, holds: HELD });
      expect(await sync(brain)).toEqual({ idle: true, body: FIRST, holds: HELD });
    }), 180_000);
  });
}
