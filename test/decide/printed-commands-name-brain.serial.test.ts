/**
 * Every command `gbrain decide proposals` prints names the brain it ran on. Proposal ids are per database, so the same id
 * is another proposal on another brain, and an accepted withdrawal has no undo there.
 *
 * Two brains hold different facts under the same proposal ids. Each printed command is taken from the real CLI's output on
 * the mounted brain, chosen by --brain, GBRAIN_BRAIN_ID or a .gbrain-mount file, and run by a shell exactly as printed
 * (its `<id>` filled in) where nothing else names a brain. It must act on the mounted brain and leave the default one alone.
 * Serial because it spawns subprocesses and writes tmpdirs.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { setRowTier } from '../../src/core/trust/page-handlers.ts';

const REPO = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const MOUNT = 'work-brain';
let root: string, elsewhere: string, inMount: string, bin: string;
const db = { host: '', mount: '' };

async function open<T>(brain: keyof typeof db, fn: (engine: PGLiteEngine) => Promise<T>): Promise<T> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: db[brain] });
  try { return await fn(engine); } finally { await engine.disconnect(); }
}
const seed = (brain: keyof typeof db) => open(brain, async engine => {
  await engine.initSchema();
  const facts = ['leads research', 'leads design', 'keeps bees', 'has bees', 'owns beehives'].map(claim => `${brain}: Alice ${claim}`);
  for (const fact of facts) {
    await engine.executeRaw("INSERT INTO facts(source_id, entity_slug, fact, source, visibility) VALUES ('default','people/alice-example',$1,'chat','world')", [fact]);
  }
  await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, fact_hash) SELECT source_id, visibility, gbrain_fact_fingerprint(fact) FROM facts WHERE id = 3`);
  await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = 3');
  await engine.executeRaw(`INSERT INTO decide_proposals(source_id, sweep_id, pair_index, new_fact_id, old_fact_id, p_supersede, proposal_floor) VALUES ('default','s1',0,2,1,0.9,0.5)`);
  await engine.executeRaw(`INSERT INTO decide_review_proposals(kind, source_id, sweep_id, a_ref, b_ref, p_action, status)
    VALUES ('withdraw','default','r1','3','4',0.97,'pending'), ('withdraw','default','r1','3','5',0.97,'accepting')`);
});
const state = (brain: keyof typeof db) => open(brain, async engine => ({
  ended: (await engine.executeRaw<{ id: number }>('SELECT id::int AS id FROM facts WHERE expired_at IS NOT NULL ORDER BY id')).map(f => f.id),
  proposals: (await engine.executeRaw<{ status: string }>('SELECT status FROM decide_proposals ORDER BY id')).map(p => p.status),
  reviews: (await engine.executeRaw<{ status: string }>('SELECT status FROM decide_review_proposals ORDER BY id')).map(p => p.status),
}));

async function shell(command: string, opts: { cwd?: string; brain?: string; exits?: number } = {}): Promise<string> {
  const proc = Bun.spawn(['sh', '-c', command], {
    cwd: opts.cwd ?? elsewhere, stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env as Record<string, string>, PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: root, GBRAIN_HOME: root, GBRAIN_MOUNTS_PATH: join(root, '.gbrain', 'mounts.json'),
      GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_BRAIN_ID: opts.brain ?? '', GBRAIN_SOURCE: '', GBRAIN_DATABASE_URL: '', DATABASE_URL: '' },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== (opts.exits ?? 0)) throw new Error(`${command} exited ${code}\n${out}\n${err}`);
  return opts.exits ? `${out}\n${err}` : out;
}
const printed = (out: string, pattern: RegExp, id: string) => {
  const command = pattern.exec(out)?.[1];
  if (!command) throw new Error(`${pattern} is not in:\n${out}`);
  return command.replace('<id>', id);
};

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-printed-brain-')));
  [elsewhere, inMount, bin] = ['elsewhere', 'in-mount', 'bin'].map(d => join(root, d)) as [string, string, string];
  for (const dir of [elsewhere, inMount, bin, join(root, '.gbrain'), join(root, 'mount-clone')]) mkdirSync(dir);
  writeFileSync(join(bin, 'gbrain'), `#!/bin/sh\nexec '${process.execPath}' --no-env-file run '${REPO}/src/cli.ts' "$@"\n`);
  chmodSync(join(bin, 'gbrain'), 0o755);
  writeFileSync(join(inMount, '.gbrain-mount'), `${MOUNT}\n`, { mode: 0o600 });
  db.host = join(root, '.gbrain', 'brain.pglite'); db.mount = join(root, 'mount.pglite');
  writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: db.host, embedding_disabled: true }));
  writeFileSync(join(root, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [
    { id: MOUNT, path: join(root, 'mount-clone'), engine: 'pglite', database_path: db.mount, enabled: true }] }));
  await seed('host'); await seed('mount');
}, 240_000);
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

test('the Accept, Reverse with, WITHDRAW and Resume commands act on the brain that printed them', async () => {
  const host = await state('host');
  expect(host).toEqual({ ended: [3], proposals: ['pending'], reviews: ['pending', 'accepting'] });
  const run = async (command: string, mount: Partial<typeof host>) => {
    const out = await shell(command);
    expect({ command, host: await state('host') }).toEqual({ command, host });
    expect({ command, mount: await state('mount') }).toMatchObject({ command, mount });
    return out;
  };

  const byEnv = await shell('gbrain decide proposals list', { brain: MOUNT });
  const accepted = await run(printed(byEnv, /^Accept: (gbrain .*? <id>) \|/m, '1'), { ended: [1, 3], proposals: ['accepted'] });
  await run(printed(accepted, /Reverse with: (gbrain .*)$/m, ''), { ended: [3], proposals: ['undone'] });

  const byFile = await shell('gbrain decide proposals list', { cwd: inMount });
  await run(printed(byFile, /^WITHDRAW .* Accept: (gbrain .*)$/m, '1'), { ended: [3, 4], reviews: ['accepted', 'accepting'] });

  const byFlag = await shell(`gbrain decide proposals list --status accepting --brain ${MOUNT}`);
  await run(printed(byFlag, /^Resume accepting rows: (gbrain .*? r<id>)/m, '2'), { ended: [3, 4, 5], reviews: ['accepted', 'accepted'] });
}, 240_000);

test('the commands a refused accept or undo prints name the brain, and suggest saving a withdrawn claim privately', async () => {
  await open('mount', async engine => {
    await engine.executeRaw(`INSERT INTO facts(source_id, entity_slug, fact, source, visibility) VALUES ('default','people/alice-example','mount: Alice keeps goats','chat','private'), ('default','people/alice-example','mount: Alice sold the goats','chat','private')`);
    await engine.executeRaw(`INSERT INTO decide_proposals(source_id, sweep_id, pair_index, new_fact_id, old_fact_id, p_supersede, proposal_floor) VALUES ('default','s2',0,7,6,0.9,0.5)`);
    await engine.executeRaw(`INSERT INTO decide_review_proposals(kind, source_id, sweep_id, a_ref, b_ref, p_action, status) VALUES ('withdraw','default','r2','3','7',0.97,'pending')`);
    expect(await setRowTier(engine, { table: 'facts', id: 6, sourceId: 'default', tier: 'operator_curated', ceiling: 'user_confirmed' })).toBe(true);
  });
  const commands = (out: string) => [...out.matchAll(/gbrain (?:decide proposals (?:accept|reject|undo) r?\d|remember)[^\n]*/g)].map(m => m[0]);
  for (const [command, exits, count] of [['accept 2', 3, 1], ['accept 2 --json', 3, 2], ['accept r3', 1, 1], ['accept r3 --json', 1, 1], ['undo r1', 1, 1], ['undo r1 --json', 1, 1]] as const) {
    const found = commands(await shell(`gbrain decide proposals ${command}`, { brain: MOUNT, exits }));
    expect({ command, enough: found.length >= count, found }).toMatchObject({ command, enough: true });
    for (const c of found) expect(c).toContain(`--brain ${MOUNT}`);
    if (command.startsWith('undo')) expect(found[0]).toContain('--visibility private');
  }
}, 240_000);
