/**
 * Printed commands name the brain they are for.
 *
 * Protects: every command `gbrain trust review`, an owner confirmation, a refused or previewed `gbrain forget` and the stuck-proposal line of `gbrain doctor` print carries `--brain <id>`, in text and in --json, and
 * `gbrain forget` says which brain it changed when more than one is registered. The brain is the one the command opened. Fails when one of them prints a command that leaves the brain to the reader's shell.
 */
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cliForceExit from '../src/core/cli-force-exit.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { installCliRouting, noteResolvedBrain, __resetCliRoutingForTests } from '../src/core/fix-routing.ts';
import { cliRoutingProvider } from '../src/cli/fix-routing-provider.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { privateFactNotice } from '../src/core/interop-notices.ts';
import { purgeHostOnly } from '../src/core/facts/purge.ts';
import { operations } from '../src/core/operations.ts';
import { computeDoctorReport, type Check } from '../src/commands/doctor.ts';
import { lastKnownCheck } from '../src/commands/doctor/last-known.ts';
import { confirmTierCrossingAccepts, localTrustBackend, runTrustOwnerCommand } from '../src/commands/trust.ts';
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
  const confirmed = await fact('Alice leads sales');
  expect(await setRowTier(engine, { table: 'facts', id: confirmed, sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
  const crossing = (await engine.executeRaw<{ id: number }>(`INSERT INTO decide_proposals(source_id, sweep_id, pair_index, new_fact_id, old_fact_id, p_supersede, proposal_floor)
    VALUES ('default','s0',0,$1,$2,0.9,0.5) RETURNING id::int AS id`, [older, confirmed]))[0]!.id;
  const trust = (sub: string, ...args: string[]) => output(() => runTrustOwnerCommand(localTrustBackend(engine), sub, args));
  const text = (await trust('review')).split('\n').filter(l => /^ {9}\w+ +gbrain /.test(l));
  expect(text).toHaveLength(8);
  for (const line of text) expect(line).toEndWith('--brain work-brain');
  const json = argvs(JSON.parse(await trust('review', '--json')));
  expect(json.map(a => a.slice(1, 4).join(' '))).toContain(`forget ${newer} --source`);
  for (const argv of json) expect(argv.slice(-2)).toEqual(['--brain', 'work-brain']);
  const bare = await trust('review', '--accept-all', '--json');
  expect(bare).toContain('gbrain trust review --accept-all --from default --since 7d --brain work-brain; run gbrain trust review --brain work-brain to see');
  const asked = await confirmTierCrossingAccepts(engine, [crossing], ['gbrain', 'decide', 'proposals', 'accept', String(crossing), '--json'])
    .then(() => null, (e: { fix?: { user_message?: string } }) => e.fix?.user_message);
  expect(asked).toEndWith(`gbrain decide proposals accept ${crossing} --brain work-brain`);
  expect(await trust('review', '--accept-all', '--kind', 'contradiction')).toContain('gbrain trust review --kind contradiction --brain work-brain');
  for (const out of [await trust('confirm', `f${newer}`), await trust('confirm', `f${newer}`, '--json')]) {
    const commands = [...out.matchAll(/gbrain trust confirm f\d+[^\n"]*/g)].map(m => m[0]);
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect(c).toContain('--brain work-brain');
  }
}));

test('the stuck-proposal line of doctor', async () => {
  const stuck = (newer: string) => engine.executeRaw(`INSERT INTO decide_review_proposals(kind, source_id, sweep_id, a_ref, b_ref, p_action, status, decided_at)
    VALUES ('withdraw','default','r1','1',$1,0.97,'accepting', now() - interval '1 hour')`, [newer]);
  const check = async () => (await decideHealthEntry.run({ engine, progress: { heartbeat() {} } } as never) as Check[])[0]!;
  const report = (c: Check) => { const r = computeDoctorReport([c]).checks[0]!; return `${r.message}\n${JSON.stringify(r.details)}`; };
  await stuck('2');
  const one = await check();
  expect(JSON.stringify(one)).not.toContain('--brain'); // stored in the brain's database, so the report adds it
  expect([...report(one).matchAll(/resume with gbrain decide proposals accept r\d+ --brain work-brain\b/g)]).toHaveLength(2);
  expect(report(lastKnownCheck(one, new Date().toISOString(), 'budget'))).toMatch(/^Last known, .*accept r\d+ --brain work-brain$/m);
  await stuck('3');
  expect(report(await check())).toContain('gbrain decide proposals list --status accepting --brain work-brain (then accept each id with gbrain decide proposals accept r<id> --brain work-brain)');
});

test('a refused or previewed forget', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite' }));
  const id = String(await fact('Alice plays chess'));
  const said = async (...args: string[]) => await output(() => runForget(engine, [...args, '--json']));
  expect(await said(id, '999')).toContain(`gbrain forget ${id} --brain work-brain`);
  expect(await said(id, '--request-id')).toContain(`gbrain forget ${id} --brain work-brain generates one`);
  expect(await said(id, '--dry-run')).toContain(`Run gbrain forget ${id} --purge --dry-run --brain work-brain to preview a purge, or gbrain forget ${id} --brain work-brain to`);
  expect(await output(() => runForget(engine, ['--purge', '--match', 'plays chess']))).toContain('gbrain forget <id> --purge --brain work-brain');
  const refused = await said(id, '--purge');
  expect(refused).toContain(`gbrain forget ${id} --purge --dry-run --brain work-brain)`);
  expect(refused).toContain(`gbrain forget ${id} --purge --yes --brain work-brain --request-id <new uuid>`);
  const op = await operations.find(o => o.name === 'purge_fact')!.handler({ engine, config: { engine: 'pglite' }, remote: false, dryRun: false, sourceId: 'default', logger: console }, { id: Number(id), confirm: 'wrong', request_id: crypto.randomUUID() })
    .then(() => null, (e: { suggestion?: string }) => e.suggestion);
  expect(op).toContain(`gbrain forget ${id} --purge --dry-run --brain work-brain)`);
  expect(privateFactNotice(id).why).toContain(`gbrain forget ${id} --brain work-brain`);
  expect(purgeHostOnly(id).suggestion).toContain("add --brain with this brain's id");
}));

test('the brain named is the one the command opened', async () => withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'host' }, async () => {
  const routing = cliRoutingProvider(() => 'forget', []);
  expect(routing()?.brain).toBe('host');
  noteResolvedBrain('work-brain');
  expect(routing()?.brain).toBe('work-brain');
}));

test('forget says which brain it changed when more than one is registered', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  const forget = async (...args: string[]) => output(async () => runForget(engine, [String(await fact(`Alice keeps bees ${args.length}`)), ...args]));
  expect(await forget()).toMatch(/^Forgot fact id=\d+$/m);
  writeFileSync(join(home, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'work-brain', path: home, engine: 'pglite', database_path: join(home, 'x.pglite'), enabled: true }] }));
  expect(await forget('--source', 'default')).toMatch(/^Forgot fact id=\d+ in brain work-brain$/m);
  expect(JSON.parse(await forget('--source', 'default', '--json'))).toMatchObject({ expired: true, brain: 'work-brain' });
}));
