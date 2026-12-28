#!/usr/bin/env bun
// An example program for GBrain's `spend.hook`. UNSUPPORTED, best effort: it's yours to change.
// Nobody promises that these limits hold. Several calls at once can pass one, and it counts this machine only.
//
// GBrain runs it before and after every paid model call, with one line of JSON on stdin. Before a call it adds the
// estimate to its count, or prints {"stop":true,"reason":"..."}. After the call it corrects the count to the real cost.
// A call that never gets its "after" stays counted at the estimate. A call no limit covers goes ahead and isn't counted, so
// a new limit starts at 0. The count is written without waiting for the disk: a power cut can lose the last amounts.
//
// Limits: spend-limits.json beside this file, read on every call:
//   { "limits": [ { "usd": 20, "per": "day" }, { "usd": 2, "per": "run", "feature": "synthesize" } ] }
//   usd      the amount, in dollars
//   per      "call", "run" (one command, job or cycle), "day" (the last 24 hours) or "all" (ever)
//   feature  only these features: a name or a list, as in `gbrain usage` and GBrain's messages. Without it: everything
//   kind     only this kind of call: chat, embedding, multimodal, rerank, decide, transcription, web_search
//   client   only this guest (its connection id); "*" gives every guest the amount for itself
//   each     "source": every source gets the amount for itself
//   job      only inside this kind of job: "cycle" for the nightly cycle, "embed-backfill", ...
//   unknown  a model without a known price: "go" (default, counts as 0), "stop", or the price to count it at, in
//            dollars per million tokens: {"input": 3, "output": 15}
//   note     yours; it's shown when the limit stops something
//   from     the GBrain setting this limit was copied from. `gbrain config set` of that setting changes it here too
// The amount typed as --max-usd for a command also counts as a limit for that run.
import { Database } from 'bun:sqlite';
import { readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const dir = import.meta.dir;
const event = JSON.parse(await Bun.stdin.text());
const { limits } = JSON.parse(readFileSync(join(dir, 'spend-limits.json'), 'utf8'));
for (const limit of limits) {
  if (!(typeof limit.usd === 'number' && limit.usd >= 0)) throw new Error(`"usd" must be a number: ${JSON.stringify(limit)}`);
  if (!['call', 'run', 'day', 'all'].includes(limit.per)) throw new Error(`"per" must be call, run, day or all: ${JSON.stringify(limit)}`);
}
if (event.event === 'test') process.exit(0);

const hour = Math.floor(Date.now() / 3_600_000);
const who = [event.feature, event.kind, event.caller.client ?? '', event.run.source ?? '', event.run.job ?? ''];
const run = event.run.id ?? event.id;

const features = limit => limit.feature === undefined ? null : [limit.feature].flat();
const applies = limit => (features(limit)?.includes(event.feature) ?? true) && (!limit.kind || limit.kind === event.kind) && (!limit.job || limit.job === event.run.job)
  && (!limit.client || (limit.client === '*' ? event.caller.client !== null : limit.client === event.caller.client));
const typed = event.run.limit_usd === null ? [] : [{ usd: event.run.limit_usd, per: 'run', note: '--max-usd' }];
const covering = [...typed, ...limits.filter(applies)];
if (covering.length === 0) process.exit(0);

const file = join(dir, 'spend-limits.sqlite');
let db;
const open = () => {
  db = new Database(file, { create: true });
  db.exec('PRAGMA busy_timeout = 1500; PRAGMA synchronous = OFF');
  db.exec(`CREATE TABLE IF NOT EXISTS hours (hour INTEGER, feature TEXT, kind TEXT, client TEXT, source TEXT, job TEXT, usd REAL, PRIMARY KEY (hour, feature, kind, client, source, job));
    CREATE TABLE IF NOT EXISTS runs (run TEXT, hour INTEGER, feature TEXT, kind TEXT, client TEXT, source TEXT, job TEXT, usd REAL, PRIMARY KEY (run, feature, kind, client, source, job))`);
};
const add = usd => {
  db.query('INSERT INTO hours VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT DO UPDATE SET usd = usd + ?7').run(hour, ...who, usd);
  db.query('INSERT INTO runs VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT DO UPDATE SET usd = usd + ?8, hour = ?2').run(run, hour, ...who, usd);
};
/** What this limit has seen so far. */
const spent = limit => {
  if (limit.per === 'call') return 0;
  const [where, values] = [[], []];
  const only = (sql, ...v) => { where.push(sql); values.push(...v); };
  if (limit.per === 'run') only('run = ?', run);
  if (limit.per === 'day') only('hour > ?', hour - 24);
  if (features(limit)) only(`feature IN (${features(limit).map(() => '?').join(',')})`, ...features(limit));
  if (limit.kind) only('kind = ?', limit.kind);
  if (limit.job) only('job = ?', limit.job);
  if (limit.client) only('client = ?', event.caller.client);
  if (limit.each === 'source') only('source = ?', event.run.source ?? '');
  return db.query(`SELECT COALESCE(SUM(usd), 0) AS usd FROM ${limit.per === 'run' ? 'runs' : 'hours'} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).get(...values).usd;
};
const dollars = usd => `$${usd >= 0.01 || usd === 0 ? usd.toFixed(2) : usd.toPrecision(1)}`;

const price = limits.filter(applies).map(l => l.unknown).find(u => typeof u === 'object');
const priced = (input, output) => price ? ((input ?? 0) * price.input + (output ?? 0) * price.output) / 1e6 : 0;
/** What a call counts before it's made. */
const guess = event.estimate_usd ?? priced(event.input_tokens, event.max_output_tokens);

const count = () => db.transaction(() => {
  if (event.event === 'after') {
    const cost = event.cost_usd ?? (event.usage && priced(event.usage.input_tokens, event.usage.output_tokens));
    if (cost !== null) add(cost - guess);
    return null;
  }
  for (const limit of covering) {
    const label = `${dollars(limit.usd)} per ${limit.per === 'all' ? 'lifetime' : limit.per}${limit.note ? ` (${limit.note})` : ''}`;
    if (event.estimate_usd === null && limit.unknown === 'stop') return { stop: true, reason: `the cost of this call of ${event.model} can't be estimated, and the limit of ${label} needs that. ${dir}/spend-limits.json` };
    const used = spent(limit);
    if (used + guess > limit.usd) return { stop: true, reason: `the limit of ${label} is used up: ${dollars(used)} so far, and this call could cost ${dollars(guess)}. ${dir}/spend-limits.json` };
  }
  add(guess);
  if (Math.random() < 0.001) db.query('DELETE FROM runs WHERE hour < ?').run(hour - 24 * 7);
  return null;
}).immediate();

let answer;
try {
  open();
  answer = count();
} catch (error) {
  // A count file a power cut damaged is set aside, and the count starts again.
  if (!/^SQLITE_(CORRUPT|NOTADB)/.test(error.code)) throw error;
  db?.close();
  rmSync(`${file}-journal`, { force: true });
  renameSync(file, `${file}.damaged`);
  open();
  answer = count();
}
if (answer) console.log(JSON.stringify(answer));
