/**
 * Scratch fixture builder (never committed). Builds a managed PGLite brain through the real write paths:
 * submitPageMutation (put_page), runPersistenceEffects (settleManagedGitEffects), refreshWorktree after a real upstream push,
 * runManagedSourceLifecycle (add/archive/restore), setupRefreshFixture (claimWorktree + activation + managed sync).
 * No raw INSERT into any carried table. Usage:
 *   bun build-fixture.ts --out DIR --pages P --writes-per-page W [--push-every N] [--topo-every N] [--seed S]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const WT = '/var/tmp/m3/fx-wt';
const { PGLiteEngine } = await import(`${WT}/src/core/pglite-engine.ts`);
const { setupRefreshFixture, page } = await import(`${WT}/test/helpers/worktree-refresh-fixture.ts`);
const { runPersistenceEffects } = await import(`${WT}/src/core/persistence/effects.ts`);
const { localHostId } = await import(`${WT}/src/core/persistence/identity.ts`);
// Diagnostic twin of test/helpers/managed-brain.ts settleManagedGitEffects: same pass and query, same bound
// (30 s x GBRAIN_TEST_WAIT_MULTIPLIER). On the bound it logs the open effect rows (and Git lock files), then keeps
// waiting up to DIAG_MAX_MS so the run shows whether the effect ever commits and how long it took. Every overrun is
// counted in fixture.json (bound_overruns); it is a diagnosis, not a pass.
const BOUND_MS = 30_000 * Number(process.env.GBRAIN_TEST_WAIT_MULTIPLIER ?? '1'); const DIAG_MAX_MS = Number(process.env.DIAG_MAX_MS ?? '1800000');
let overruns: any[] = [];
const settleManagedGitEffects = async (engine: any, sourceId: string) => {
  const t0 = performance.now(); let dumped = 0;
  for (;;) {
    await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
    const open = await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE source_id=$1 AND kind='git' AND state<>'committed'", [sourceId]);
    const el = performance.now() - t0;
    if (!open.length) { if (dumped) { overruns[overruns.length - 1].settled_ms = el; say(`DIAG settled ${sourceId} after ${Math.round(el)} ms`); } return; }
    if (el > BOUND_MS && el > dumped * 60_000 + BOUND_MS - 1) {
      const rows = await engine.executeRaw("SELECT now()::text AS now, (to_jsonb(e) - 'data')::text AS meta, left(e.data::text, 800) AS data FROM persistence_effects e WHERE source_id=$1 AND kind='git' AND state<>'committed' ORDER BY id LIMIT 5", [sourceId]);
      let locks = ''; try { locks = String((await import('node:child_process')).execFileSync('bash', ['-c', `find ${OUT} -name '*.lock' -path '*.git*' 2>/dev/null | head -5`])); } catch {}
      say(`DIAG over bound ${sourceId} el=${Math.round(el)}ms open=${open.length} rows=${JSON.stringify(rows)} locks=${JSON.stringify(locks)}`);
      if (!dumped) overruns.push({ at_write: done, source: sourceId, open: open.length, first_rows: rows });
      dumped++;
    }
    if (el > DIAG_MAX_MS) throw new Error(`${open.length} Git effect(s) of ${sourceId} still open after ${DIAG_MAX_MS} ms (diagnostic bound)`);
    await Bun.sleep(50);
  }
};
const { disposePersistenceConsumer } = await import(`${WT}/src/core/persistence/service.ts`);
const { runManagedSourceLifecycle } = await import(`${WT}/src/core/persistence/source-lifecycle.ts`);
const { submitPageMutation } = await import(`${WT}/src/core/persistence/page-mutations.ts`);
const { refreshWorktree } = await import(`${WT}/src/core/persistence/worktree-refresh.ts`);

const arg = (n: string, d?: string) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : process.argv[i + 1]; };
const OUT = arg('out')!; const P = Number(arg('pages', '2000')); const W = Number(arg('writes-per-page', '3'));
const PUSH_EVERY = Number(arg('push-every', '100')); const TOPO_EVERY = Number(arg('topo-every', '500')); const SEED = Number(arg('seed', '42'));
const PGURL = arg('pg-admin-url'); const PGDB = arg('pg-db');
const SETTLE_EVERY = Number(arg('settle-every', '200'));
mkdirSync(OUT, { recursive: true });
process.env.GBRAIN_HOME = join(OUT, 'home'); delete process.env.DATABASE_URL; delete process.env.GBRAIN_DATABASE_URL; process.env.GBRAIN_GIT_ALLOW_FILE_TRANSPORT = '1';
let s = SEED >>> 0; const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
const WORDS = 'alpha brain page note fact person company meeting decision summary customer roadmap hiring metric launch partner review contract invoice risk plan'.split(' ');
const body = (i: number, rev: number) => { const n = 1200 + Math.floor(rnd() * 2600); let t = `Page ${i} revision ${rev}. `; while (t.length < n) t += WORDS[Math.floor(rnd() * WORDS.length)] + (rnd() < 0.1 ? '.\n' : ' '); return t; };

let engine: any;
if (PGURL) {
  const postgres = (await import('/var/tmp/m3/fx-wt/vendor/postgres/src/index.js' as any)).default; const { PostgresEngine } = await import(`${WT}/src/core/postgres-engine.ts`);
  const admin = postgres(PGURL, { max: 1, prepare: false });
  await admin.unsafe(`DROP DATABASE IF EXISTS ${PGDB} WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE ${PGDB} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu ICU_LOCALE 'en-US' LOCALE 'C.UTF-8'`); await admin.end();
  const u = new URL(PGURL); u.pathname = `/${PGDB}`; engine = new PostgresEngine(); await engine.connect({ database_url: u.toString(), poolSize: 4 });
  writeFileSync(join(OUT, 'pg-url.txt'), u.toString());
} else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite', database_path: join(OUT, 'brain.pglite') }); }
await engine.initSchema();
const T0 = performance.now();
const f = await setupRefreshFixture(engine, OUT);
const log: string[] = [];
const say = (m: string) => { const l = `[${((performance.now() - T0) / 1000).toFixed(0)}s] ${m}`; console.log(l); log.push(l); };
say(`setup done pages=${P} writes_per_page=${W} sources=${f.alpha},${f.beta}`);
const srcOf = (i: number) => (i % 10 < 7 ? f.alpha : f.beta);
const total = P * W; let done = 0, pushes = 0, topo = 0;
const aux = 'aux-' + randomUUID().slice(0, 6); let auxAdded = false; let auxArchived = false;
const auxPath = join(f.root, 'aux');
let retries = 0;
const put = async (i: number, rev: number) => {
  const params = { slug: `notes/p${i}`, force: rev > 0, request_id: randomUUID(), content: `---\ntitle: Page ${i}\ntype: note\n---\n${body(i, rev)}\n` };
  for (let a = 0; ; a++) {
    try { return await submitPageMutation(f.ctx(srcOf(i)), { operation: 'put_page', params }); }
    catch (e: any) {
      if (!e?.retryable || a >= 300) throw e;
      retries++; const ms = Number(String(e.detail ?? '').match(/retry_after_ms=(\d+)/)?.[1] ?? 2000);
      if (a % 10 === 0) say(`retry ${e.code} attempt ${a + 1} wait ${ms} ms`);
      await new Promise(r => setTimeout(r, Math.max(ms, 500)));
    }
  }
};
const revs = new Array(P).fill(0);
for (let n = 0; n < total; n++) {
  const i = n < P ? n : Math.floor(rnd() * P);
  await put(i, revs[i]++); done++;
  if (done % SETTLE_EVERY === 0) { await settleManagedGitEffects(engine, f.alpha); await settleManagedGitEffects(engine, f.beta); }
  if (done % PUSH_EVERY === 0) {
    f.push(`alpha/up${pushes}.md`, page(`Up ${pushes}`, `upstream change ${pushes}`)); pushes++;
    await settleManagedGitEffects(engine, f.alpha);
    try { await refreshWorktree(engine, f.alpha); } catch (e) { say(`refresh error ${String(e).slice(0, 160)}`); }
  }
  if (done % TOPO_EVERY === 0) {
    await settleManagedGitEffects(engine, f.alpha); await settleManagedGitEffects(engine, f.beta);
    const ops = !auxAdded ? ['add'] : auxArchived ? ['restore'] : ['archive'];
    for (const op of ops) {
      try { await runManagedSourceLifecycle(engine, { operation: op, sourceId: aux, path: auxPath, name: aux, createDirectory: true } as any); topo++; if (op === 'add') auxAdded = true; auxArchived = op === 'archive'; }
      catch (e) { say(`topology ${op} error ${String(e).slice(0, 200)}`); }
    }
  }
  if (done % 1000 === 0) say(`writes ${done}/${total} pushes=${pushes} topo=${topo} retries=${retries}`);
}
await settleManagedGitEffects(engine, f.alpha); await settleManagedGitEffects(engine, f.beta);
if (auxArchived) await runManagedSourceLifecycle(engine, { operation: 'restore', sourceId: aux, path: auxPath, name: aux } as any).catch(() => undefined);
say(`build done writes=${done} pushes=${pushes} topology_ops=${topo}`);
writeFileSync(join(OUT, 'fixture.json'), JSON.stringify({ pages: P, writes_per_page: W, writes: done, retries, bound_overruns: overruns, pushes, topology_ops: topo, alpha: f.alpha, beta: f.beta, aux, build_s: (performance.now() - T0) / 1000, seed: SEED, push_every: PUSH_EVERY, topo_every: TOPO_EVERY, settle_every: SETTLE_EVERY }, null, 1));
await disposePersistenceConsumer(engine); await engine.disconnect();
