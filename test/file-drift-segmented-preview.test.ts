/**
 * A page stored in segments whose file and database copy differ can be repaired, with `gbrain sources reconcile` and with
 * `gbrain repair file-drift`. Both previews run on a read-only connection, which refused the staging row the preparation opened;
 * a preview now stages nothing. The apply takes the file's text whole and keeps what only the database has. An unexpected
 * fault is printed with its cause. Runs on PGLite and, with DATABASE_URL, Postgres.
 */
import { expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runReconcileCli } from '../src/commands/source-reconcile.ts';
import { configDir } from '../src/core/config.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { materializedSnapshot } from '../src/core/persistence/segmented-apply.ts';
import { runReconcilePreview } from '../src/core/persistence/reconcile.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { createReadOnlyEngine } from '../src/core/read-only-engine.ts';
import { resolveRepairScope, type RepairPlanOptions } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const logger = { info() {}, warn() {}, error() {} };
const SLUG = 'notes/long';
const lines = Array.from({ length: 22_000 }, (_, i) => `Widget number ${i} was made on a quiet morning, checked twice, packed in a box and sent to its new home.`);
const FACTS = ['## Facts', '', '<!--- gbrain:facts:begin -->',
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|---|---|---|---|---|---|---|---|---|',
  '| 1 | Widgets are blue | fact | 0.9 | world | medium | 2026-01-01 |  | example |  |',
  '| 2 | The blue is a trade secret | fact | 0.9 | private | medium | 2026-01-01 |  | example |  |',
  '<!--- gbrain:facts:end -->'].join('\n');
const TIMELINE = '<!-- timeline -->\n\n## Timeline\n\n- 2026-01-01: First event.';
const page = (o: { title?: string; tags?: string; text?: string[]; facts?: string }) =>
  `---\ntype: note\ntitle: ${o.title ?? 'Long'}\n${o.tags ?? ''}---\n\n${(o.text ?? lines).join('\n\n')}\n\n${o.facts ? `${o.facts}\n\n` : ''}${TIMELINE}\n`;
const edited = lines.map((line, i) => i % 1_000 === 7 ? `${line} Somebody added this to the file.` : line).filter((_, i) => i % 1_000 !== 9).concat('The file ends with a line of its own.');

type Plan = { preview_hash?: string; outcomes?: Record<string, number>; listing?: Array<{ item: string; class: string; detail?: string }> };
async function repair(engine: BrainEngine, connection: BrainEngine, opts: Partial<RepairPlanOptions> & { expect?: string }): Promise<Plan> {
  return withVerifiedLocalRegistration(connection, await registerLocalWriter(engine, 'cli'), async () =>
    (await repairRunner(connection, { apply: opts.expect !== undefined, logger })).run('file-drift', await resolveRepairScope(connection, 'default'),
      { explicit: true, sourceFlag: 'default', ...opts } as never)) as unknown as Plan;
}
/** Everything a preview could write for this page: its row, versions, staged bodies, segments and requests. */
const stored = (engine: BrainEngine) => engine.executeRaw(`SELECT p.knowledge_revision::text, p.body_generation::text, p.content_hash, p.updated_at::text,
  (SELECT count(*)::int FROM page_body_stagings) AS stagings, (SELECT count(*)::int FROM page_body_manifest) AS segments,
  (SELECT count(*)::int FROM page_versions) AS versions, (SELECT count(*)::int FROM persistence_requests) AS requests FROM pages p WHERE p.slug=$1`, [SLUG]);
const body = async (engine: BrainEngine) => (await materializedSnapshot(engine, await engine.readPageSnapshot(SLUG, { sourceId: 'default' })))!;
const printed = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(call => call.join(' ')).join('\n');

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (first: string, run: (b: { engine: BrainEngine; root: string; file: string }) => Promise<void>) => () => managedBrain(async ({ engine, root }) => {
    expect((await performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true })).status).toBe('first_sync');
    const [row] = await engine.executeRaw<{ body_storage: string; bytes: string }>('SELECT body_storage, body_bytes::text AS bytes FROM pages WHERE slug=$1', [SLUG]);
    expect(row!.body_storage).toBe('segmented'); expect(Number(row!.bytes)).toBeGreaterThan(2_000_000);
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.addTimelineEntry(SLUG,
      { date: '2026-02-01', summary: 'A database-only event.', source: 'example', detail: '' }, { sourceId: 'default' }), TEST_WRITE_ATTRIBUTION));
    await run({ engine, root, file: join(root, `${SLUG}.md`) });
  }, { databaseUrl, setup: ({ root }: { root: string }) => {
    git(root, 'init', '-q'); mkdirSync(join(root, 'notes')); writeFileSync(join(root, `${SLUG}.md`), first); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'pages');
  } } as never);

  test(`sources reconcile previews a long page, writes nothing, and its apply takes the file's text and keeps what only the database has [${backend}]`,
    brain(page({ tags: 'tags: [database-only]\n', facts: FACTS }), async ({ engine, root, file }) => {
      mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ engine: engine.kind }));
      await registerLocalWriter(engine, 'cli');
      const errors = spyOn(console, 'error').mockImplementation(() => {});
      try {
        writeFileSync(file, page({ text: edited, facts: FACTS.split('\n').filter(line => !line.includes('secret')).join('\n') }));
        const onDisk = readFileSync(file, 'utf8'), before = await stored(engine);
        const out = (name: string) => join(configDir(), name);
        const refused = await repair(engine, createReadOnlyEngine(engine, 'connect:read_only', { allowPreviewApprovalWrite: true }), { slugs: [SLUG], prefer: 'file' });
        expect(refused.listing![0]).toMatchObject({ class: 'refused', detail: expect.stringContaining(`gbrain sources reconcile default ${SLUG}`) });
        await runReconcileCli(['default', SLUG, '--brain', 'host', '--preview', '--out', out('a.json')], engine);
        expect(printed(errors)).toBe('');
        const first = JSON.parse(readFileSync(out('a.json'), 'utf8')) as { conflicts: Array<{ path: string }> };
        expect(first.conflicts.map(c => c.path)).toContain('/compiled_truth');
        writeFileSync(out('decisions.json'), JSON.stringify(first.conflicts.map(c => ({ path: c.path, action: 'take_file' }))));
        await runReconcileCli(['default', SLUG, '--brain', 'host', '--from', out('a.json'), '--decisions', out('decisions.json'), '--out', out('b.json')], engine);
        expect(printed(errors)).toBe('');
        expect(JSON.parse(readFileSync(out('b.json'), 'utf8'))).toMatchObject({ status: 'ready' });
        expect(await stored(engine)).toEqual(before);
        expect(readFileSync(file, 'utf8')).toBe(onDisk);
        await runReconcileCli(['default', SLUG, '--brain', 'host', '--apply', out('b.json'), '--request-id', randomUUID()], engine);
        expect(printed(errors)).toBe('');
      } finally { errors.mockRestore(); }
      const after = await body(engine), text = readFileSync(file, 'utf8');
      expect(after.page.compiled_truth.startsWith(`${edited.join('\n\n')}\n\n## Facts`)).toBe(true);
      expect(text).toContain(`\n\n${edited.join('\n\n')}\n\n## Facts`);
      for (const copy of [`${after.page.compiled_truth}\n${after.page.timeline}`, text])
        for (const kept of ['Widgets are blue', 'The blue is a trade secret', 'First event.', 'A database-only event.']) expect(copy).toContain(kept);
      expect(after.tags).toEqual(['database-only']); expect(text).toContain('database-only\n');
      expect(await engine.executeRaw('SELECT body_storage FROM pages WHERE slug=$1', [SLUG])).toEqual([{ body_storage: 'segmented' }]);
      git(root, 'add', '-A');
    }), 240_000);

  test(`a preview says which Timeline entries of the page the file lacks, and a decision can keep them [${backend}]`,
    brain(`${page({})}- **2026-02-03** | The agent noted a delivery.\n- **2026-02-05** | And a return.\n`, async ({ engine, file }) => {
      mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ engine: engine.kind }));
      await registerLocalWriter(engine, 'cli');
      writeFileSync(file, page({ text: edited }));
      const gone = { count: 2, earliest: '2026-02-03', latest: '2026-02-05' };
      const plan = await repair(engine, engine, { slugs: [SLUG], prefer: 'file' });
      expect(plan.listing![0]!.detail).toContain('removes 2 Timeline entries that the file lacks (dated 2026-02-03 to 2026-02-05)');
      const reconcile = (params: Record<string, unknown>) => registerLocalWriter(engine, 'cli').then(writer =>
        withVerifiedLocalRegistration(engine, writer, () => runReconcilePreview(engine, { source_id: 'default', slug: SLUG, ...params })));
      const open = await reconcile({});
      const decide = (timeline: Record<string, unknown>) => reconcile({ from: open.preview, decisions: [{ path: '/compiled_truth', action: 'take_file' }, { path: '/timeline', ...timeline }] });
      expect(open.timeline_entries_removed).toMatchObject({ ...gone, when: 'the file is taken for /timeline' });
      expect((await decide({ action: 'take_file' })).timeline_entries_removed).toMatchObject({ ...gone, when: 'this preview is applied' });
      const both = await decide({ action: 'set_value', value: open.preview.preimages.database.page.timeline });
      expect(both.timeline_entries_removed).toBeUndefined();
      const shorter = String(open.preview.preimages.database.page.timeline).replace('- 2026-01-01: First event.', '');
      await expect(decide({ action: 'set_value', value: shorter })).rejects.toThrow('would overwrite an uncommitted edit');
      await expect(decide({ action: 'take_database' })).rejects.toThrow('would overwrite an uncommitted edit');
      const resolved = join(configDir(), 'both.json'), errors = spyOn(console, 'error').mockImplementation(() => {});
      try {
        writeFileSync(resolved, JSON.stringify(both.preview));
        await runReconcileCli(['default', SLUG, '--brain', 'host', '--apply', resolved, '--request-id', randomUUID()], engine);
        expect(printed(errors)).toBe('');
      } finally { errors.mockRestore(); }
      const after = await body(engine), text = readFileSync(file, 'utf8');
      expect(after.page.compiled_truth.trim()).toBe(edited.join('\n\n'));
      for (const copy of [after.page.timeline, text]) for (const kept of ['First event.', 'The agent noted a delivery.', 'And a return.']) expect(copy).toContain(kept);
      expect(await engine.executeRaw('SELECT count(*)::int AS n FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.slug=$1', [SLUG])).toEqual([{ n: 3 }]);
    }), 240_000);

  for (const prefer of ['file', 'database'] as const)
    test(`repair file-drift --prefer ${prefer} previews a long page on a read-only connection and repairs it [${backend}]`, brain(page({ title: 'From the database' }), async ({ engine, file }) => {
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () =>
        tx.executeRaw("UPDATE pages SET knowledge_revision=gen_random_uuid(), revision_write_request_id=NULL WHERE source_id='default' AND slug=$1", [SLUG]), TEST_WRITE_ATTRIBUTION));
      writeFileSync(file, page({ title: 'From the file', text: edited }));
      const onDisk = readFileSync(file, 'utf8'), before = await stored(engine);
      const select = { slugs: [SLUG], prefer };
      const plan = await repair(engine, createReadOnlyEngine(engine, 'connect:read_only', { allowPreviewApprovalWrite: true }), select);
      expect(await stored(engine)).toEqual(before);
      expect(readFileSync(file, 'utf8')).toBe(onDisk);
      expect(plan.preview_hash).toBeString();
      const applied = await repair(engine, engine, { ...select, expect: plan.preview_hash!, yes: true } as never);
      expect(applied.outcomes).toMatchObject({ repaired: 1 });
      const after = await body(engine), text = readFileSync(file, 'utf8');
      const won = (prefer === 'file' ? edited : lines).join('\n\n');
      expect(after.page.title).toBe(prefer === 'file' ? 'From the file' : 'From the database');
      expect(after.page.compiled_truth.trim()).toBe(won);
      expect(text).toContain(`\n\n${won}\n\n<!-- timeline -->`);
      for (const copy of [after.page.timeline, text]) for (const kept of ['First event.', 'A database-only event.']) expect(copy).toContain(kept);
    }), 240_000);
}

test('sources reconcile prints the cause of an unexpected fault, without connection details', () => managedBrain(async ({ engine }) => {
  mkdirSync(configDir(), { recursive: true }); writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ engine: engine.kind }));
  await registerLocalWriter(engine, 'cli');
  const snapshot = spyOn(engine, 'readPageSnapshot').mockRejectedValue(new Error('the disk said no to postgresql://someone:hunter2@db.example.invalid/brain'));
  const errors = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await runReconcileCli(['default', SLUG, '--brain', 'host', '--preview'], engine);
    expect(printed(errors)).toContain('the disk said no to');
    expect(printed(errors)).not.toContain('hunter2');
  } finally { snapshot.mockRestore(); errors.mockRestore(); process.exitCode = 0; }
}), 60_000);
