/**
 * The operator-only local preview `--as <member>` runs as real CLI subprocesses against a repo-less PGLite brain on disk.
 * A preview shows what the member really sees, so two surfaces must keep a hidden dated bullet `- **DATE** | <slug> — text`
 * (its cited page is one the member cannot read) out of what the member gets:
 *   backlinks --group page: a referrer whose 4000-character preview ends inside the hidden bullet's header shows no header;
 *   conflicts: a page linked to the entity only inside a hidden bullet is not counted in the scanned pages.
 * Each row has the plain operator CLI (no --as) as its control: it still shows the header and counts the page.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createEngine } from '../src/core/engine-factory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';

const CLI = join(resolve(import.meta.dir, '..'), 'src', 'cli.ts');
const MEMBER = 'alice-example';
const OWNER = 'owner-example';
const HIDDEN = 'meetings/zqasview-private-sync';
const SECRET = 'zqasviewsecret';
const BEGIN = '<!--- gbrain:takes:begin -->';
const END = '<!--- gbrain:takes:end -->';
const CAP = 4000;
const CUT_ENTITY = 'people/rowan-example';
const CUT_REFERRER = 'notes/rowan-cut-header';
const COUNT_ENTITY = 'companies/larch-example';
const LINKED_ONLY_IN_BULLET = 'notes/larch-linked-in-bullet';
const VISIBLE = 'notes/larch-visible-mention';
const BULLET = `- **2025-06-18** | ${HIDDEN} — Met [Larch Example](${COUNT_ENTITY}) about ${SECRET}`;
let root: string, home: string, db: string;

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete out[key];
  return { ...out, HOME: home, GBRAIN_HOME: home, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0' };
}

async function cli(args: string[]) {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: root, env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

async function withBrain<T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const config = { engine: 'pglite' as const, database_path: db };
  const engine = await createEngine(config);
  await engine.connect(config);
  try { return await run(engine); } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
}

/** A body whose first `CAP` characters end exactly at the end of the hidden slug: a takes fence, then the hidden bullet. */
function cutBody(): string {
  const header = `- **2025-06-18** | ${HIDDEN}`;
  const fixed = `${BEGIN}\n\n${END}\n`;
  return `${BEGIN}\n${'x'.repeat(CAP - fixed.length - header.length)}\n${END}\n${header} — ${SECRET} remark\n\nZqrowantail words after the bullet.\n`;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gb-as-cut-'));
  home = join(root, 'home');
  db = join(root, 'db');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: db }));
  await withBrain(async engine => {
    await engine.initSchema();
    for (const m of [OWNER, MEMBER]) await addMember(engine, m);
    await setOwner(engine, OWNER);
    const put = (slug: string, type: string, body: string, frontmatter: Record<string, unknown> = {}) =>
      engine.putPage(slug, { type, title: slug, compiled_truth: body, timeline: '', frontmatter } as never);
    await put(HIDDEN, 'meeting', 'Private.', { visibility: 'private', readable_by: [OWNER] });
    await put(CUT_ENTITY, 'person', 'Rowan Example keeps the ledger.');
    await put(CUT_REFERRER, 'note', cutBody());
    await put(COUNT_ENTITY, 'company', 'Larch Example builds widgets.');
    await put(LINKED_ONLY_IN_BULLET, 'note', `Weekly recap.\n\n${BULLET}\n`);
    await put(VISIBLE, 'note', 'Larch Example announced a partnership.');
    const link = (from: string, to: string) => ({ from_slug: from, to_slug: to, link_type: 'mentions', context: '', link_source: 'manual', from_source_id: 'default', to_source_id: 'default' });
    await engine.addLinksBatch([link(CUT_REFERRER, CUT_ENTITY), link(LINKED_ONLY_IN_BULLET, COUNT_ENTITY), link(VISIBLE, COUNT_ENTITY)]);
  });
}, 120_000);

afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('local --as <member> keeps a hidden citation bullet out of a referrer preview and a link count', () => {
  test('backlinks --group page --as shows no cut bullet header; the operator still sees it', async () => {
    const as = await cli(['backlinks', CUT_ENTITY, '--group', 'page', '--as', MEMBER]);
    const plain = await cli(['backlinks', CUT_ENTITY, '--group', 'page']);
    expect([as.exitCode, plain.exitCode]).toEqual([0, 0]);
    const seen = (out: { stdout: string; stderr: string }) => ({ header: (out.stdout + out.stderr).includes(HIDDEN), referrer: (out.stdout + out.stderr).includes(CUT_REFERRER) });
    expect({ as: seen(as), plain: seen(plain) }).toEqual({ as: { header: false, referrer: true }, plain: { header: true, referrer: true } });
  }, 180_000);

  test('conflicts --as does not count a page linked only inside a hidden bullet; the operator counts it', async () => {
    const as = await cli(['conflicts', COUNT_ENTITY, '--as', MEMBER]);
    const plain = await cli(['conflicts', COUNT_ENTITY]);
    expect([as.exitCode, plain.exitCode]).toEqual([0, 0]);
    const pages = (out: { stdout: string }) => Number(/"pages":\s*(\d+)/.exec(out.stdout)?.[1]);
    expect({ as: pages(as), plain: pages(plain) }).toEqual({ as: 2, plain: 3 });
  }, 180_000);
});
