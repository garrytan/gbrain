/**
 * Printed commands name the brain they are for.
 *
 * Protects: every command `gbrain trust review`, an owner confirmation and the stuck-proposal line of `gbrain doctor` print carries `--brain <id>`, in text and in --json, and `gbrain forget` says which brain it changed
 * when more than one is registered. Fails when one of them prints a command that leaves the brain to the reader's shell.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cliForceExit from '../src/core/cli-force-exit.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { installCliRouting, __resetCliRoutingForTests } from '../src/core/fix-routing.ts';
import { localTrustBackend, runTrustOwnerCommand } from '../src/commands/trust.ts';
import { runForget } from '../src/commands/recall.ts';
import { decideHealthEntry } from '../src/commands/doctor/checks/decide.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine, home: string;
const fact = async (text: string) => (await engine.executeRaw<{ id: number }>(
  "INSERT INTO facts(source_id, entity_slug, fact, source, visibility) VALUES ('default','people/alice-example',$1,'chat','world') RETURNING id::int AS id", [text]))[0]!.id;

async function output(run: () => Promise<unknown>): Promise<string> {
  const out: string[] = [];
  const line = (...a: unknown[]) => { out.push(`${a.join(' ')}\n`); };
  const chunk = ((c: unknown) => { out.push(String(c)); return true; }) as never;
  const spies = [spyOn(console, 'log').mockImplementation(line), spyOn(console, 'error').mockImplementation(line),
    spyOn(process.stdout, 'write').mockImplementation(chunk), spyOn(process.stderr, 'write').mockImplementation(chunk),
    spyOn(cliForceExit, 'writeStdoutFinal').mockImplementation(async (doc: string) => { out.push(doc); })];
  try { await run(); } finally { for (const spy of spies) spy.mockRestore(); process.exitCode = 0; }
  return out.join('');
}
const argvs = (value: unknown): string[][] => Array.isArray(value) && value[0] === 'gbrain' ? [value as string[]]
  : value && typeof value === 'object' ? Object.values(value).flatMap(argvs) : [];

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-printed-commands-'));
  mkdirSync(join(home, '.gbrain'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  installCliRouting(() => ({ brain: 'work-brain', source: 'default' }));
}, 60_000);
afterEach(() => { installCliRouting(() => ({ brain: 'work-brain', source: 'default' })); });
afterAll(async () => { __resetCliRoutingForTests(); await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

test('trust review and an owner confirmation', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  const [older, newer] = [await fact('Alice leads research'), await fact('Alice leads design')];
  await engine.executeRaw(`INSERT INTO decide_proposals(source_id, sweep_id, pair_index, new_fact_id, old_fact_id, p_supersede, proposal_floor) VALUES ('default','s1',0,$1,$2,0.9,0.5)`, [newer, older]);
  const trust = (sub: string, ...args: string[]) => output(() => runTrustOwnerCommand(localTrustBackend(engine), sub, args));
  const text = (await trust('review')).split('\n').filter(l => /^ {9}\w+ +gbrain /.test(l));
  expect(text).toHaveLength(4);
  for (const line of text) expect(line).toEndWith('--brain work-brain');
  const json = argvs(JSON.parse(await trust('review', '--json')));
  expect(json.map(a => a.slice(1, 4).join(' '))).toContain(`forget ${newer} --source`);
  for (const argv of json) expect(argv.slice(-2)).toEqual(['--brain', 'work-brain']);
  expect(await trust('review', '--accept-all', '--kind', 'contradiction')).toContain('gbrain trust review --kind contradiction --brain work-brain');
  for (const out of [await trust('confirm', `f${newer}`), await trust('confirm', `f${newer}`, '--json')]) {
    const commands = [...out.matchAll(/gbrain trust confirm f\d+[^\n"]*/g)].map(m => m[0]);
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect(c).toContain('--brain work-brain');
  }
}));

test('the stuck-proposal line of doctor', async () => {
  const stuck = () => engine.executeRaw(`INSERT INTO decide_review_proposals(kind, source_id, sweep_id, a_ref, b_ref, p_action, status, decided_at)
    VALUES ('withdraw','default','r1','1','2',0.97,'accepting', now() - interval '1 hour')`);
  const message = async () => (await decideHealthEntry.run({ engine, progress: { heartbeat() {} } } as never)).map(c => c.message).join('\n');
  await stuck();
  expect(await message()).toMatch(/resume with gbrain decide proposals accept r\d+ --brain work-brain/);
});

test('forget says which brain it changed when more than one is registered', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  const forget = async (...args: string[]) => output(async () => runForget(engine, [String(await fact(`Alice keeps bees ${args.length}`)), ...args]));
  expect(await forget()).toMatch(/^Forgot fact id=\d+$/m);
  writeFileSync(join(home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'work-brain', path: home, engine: 'pglite', database_path: join(home, 'x.pglite'), enabled: true }] }));
  expect(await forget('--source', 'default')).toMatch(/^Forgot fact id=\d+ in brain work-brain$/m);
  expect(JSON.parse(await forget('--source', 'default', '--json'))).toMatchObject({ expired: true, brain: 'work-brain' });
}));
