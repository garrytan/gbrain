/**
 * Runs the storage correctness contract on one real engine.
 *
 *   bun test/storage-contract/check-engine.ts <pglite|postgres|rust> [--only W1,I2] [--core] [--planted] [--checkout <dir>] [--out <dir>]
 *
 * PostgreSQL needs STORAGE_CONTRACT_POSTGRES_URL, a server on this machine where
 * the user may create databases. With --planted, each planted fault runs too, and
 * it has to break a step that the engine alone passes. Exit 0 means that nothing
 * failed except the known failures; "unsupported" and "could not run" are printed
 * as such and never count as a pass.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { SQL } from 'bun';
import { gbrain } from './adapters/gbrain.ts';
import { rust } from './adapters/rust.ts';
import { FAULTS, plant } from './faults.ts';
import { ALREADY_BROKEN, KNOWN_FAILURES } from './known-failures.ts';
import { judge, runScenario, type Outcome } from './run.ts';
import { SCENARIOS } from './scenarios/index.ts';

const { positionals: [engine], values } = parseArgs({
  allowPositionals: true,
  options: { only: { type: 'string' }, core: { type: 'boolean' }, planted: { type: 'boolean' }, checkout: { type: 'string' }, out: { type: 'string' } },
});
if (engine !== 'pglite' && engine !== 'postgres' && engine !== 'rust') throw new Error('name an engine: pglite, postgres or rust');
const only = values.only?.split(',');
const scenarios = SCENARIOS.filter(s => only ? only.includes(s.id) : !values.core || s.core);
if (!scenarios.length || only && scenarios.length !== only.length) throw new Error(`no such scenario: ${values.only}`);

async function createDatabase() {
  const server = new URL(process.env.STORAGE_CONTRACT_POSTGRES_URL ?? 'postgresql://unset');
  if (!['localhost', '127.0.0.1'].includes(server.hostname)) throw new Error('STORAGE_CONTRACT_POSTGRES_URL has to name a server on this machine');
  const name = `contract_${crypto.randomUUID().replaceAll('-', '')}`;
  const run = async (command: string) => { const sql = new SQL(server.href); try { await sql.unsafe(command); } finally { await sql.end(); } };
  await run(`CREATE DATABASE ${name}`);
  const url = new URL(server);
  url.pathname = `/${name}`;
  return { url: url.href, drop: () => run(`DROP DATABASE ${name} WITH (FORCE)`) };
}

const adapter = engine === 'rust' ? rust : gbrain({ engine, version: 'checkout', checkout: values.checkout, createDatabase });
const steps = (outcome: Outcome) => 'broken' in outcome ? outcome.broken.map(b => b.step) : [];
const judged = (id: string, raw: Outcome): Outcome => {
  const verdict = judge(engine, id, 'broken' in raw ? raw.broken : [], KNOWN_FAILURES);
  return verdict.status === 'pass' ? raw : { ...verdict, ...(raw.notes ? { notes: raw.notes } : {}) };
};
const save = async (name: string, outcome: Outcome) => {
  if (!values.out) return;
  mkdirSync(values.out, { recursive: true });
  await Bun.write(join(values.out, `${engine}-${name}.json`), JSON.stringify(outcome, null, 1));
};
const say = (line: string) => console.log(line);

let failed = false;
for (const scenario of scenarios) {
  const started = Date.now();
  const raw = await runScenario(adapter, scenario);
  await save(scenario.id, raw);
  const outcome: Outcome = raw.status === 'pass' || raw.status === 'incomplete' || raw.status === 'fail' ? judged(scenario.id, raw) : raw;
  say(`${scenario.id} ${engine}: ${outcome.status}${'issues' in outcome ? ` (${outcome.issues.map(i => `#${i}`).join(', ')})` : ''}, ${Math.round((Date.now() - started) / 1000)} s. ${scenario.title}`);
  if (outcome.status === 'could not run') say(outcome.error);
  if (outcome.status === 'unsupported') say(`  missing: ${outcome.missing.join(', ')}`);
  if (outcome.status === 'incomplete') for (const gap of outcome.gaps) say(`  not tested: ${gap}`);
  if (outcome.status === 'fail') {
    for (const { step, detail } of outcome.broken) say(`  broken: ${step}\n    ${detail.slice(0, 600).replaceAll('\n', '\n    ')}`);
    for (const { step, issues } of outcome.fixed) say(`  fixed, so take it off the list of known failures: ${step} (${issues.map(i => `#${i}`).join(', ')})`);
  }
  for (const note of outcome.notes ?? []) say(`  note: ${note}`);
  failed ||= outcome.status === 'fail' || outcome.status === 'could not run';

  if (!values.planted || outcome.status === 'could not run' || outcome.status === 'unsupported') continue;
  const alone = new Set(steps(raw));
  for (const [name, fault] of Object.entries(FAULTS[scenario.id])) {
    const planted = await runScenario(plant(adapter, fault), scenario);
    await save(`${scenario.id}-planted ${name}`, planted);
    const caught = steps(planted).filter(step => !alone.has(step));
    const excused = ALREADY_BROKEN.find(a => a.scenario === scenario.id && a.fault === name && a.engines.includes(engine));
    say(`  planted "${name}": ${planted.status === 'could not run' ? `could not run\n${planted.error}` : caught.length ? `caught by ${caught.length} more steps` : excused ? `the engine already does this (#${excused.issue})` : 'NOT CAUGHT'}`);
    failed ||= planted.status === 'could not run' || !caught.length && !excused;
  }
}
process.exit(failed ? 1 : 0);
