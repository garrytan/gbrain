/**
 * A forgotten or purged claim is kept by a fingerprint that ignores signs, so forgetting "margin was -12%" also ended
 * "margin was 12%", or refused to save it. The ledgers keep the claim's signs beside the fingerprint since v361. A row
 * from before that, or from a gbrain that does not know the column, still covers both.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExtractFacts } from '../../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { durableGitRepo } from '../helpers/git-publication.ts';
import { managedBrain } from '../helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { testWaitMs } from '../helpers/wait-for.ts';
import { withEnv } from '../helpers/with-env.ts';

const ENTITY = 'companies/acme-example';
const PAIRS = [
  ['Operating margin was -12% in 2026', 'Operating margin was 12% in 2026'],
  ['The room must stay <18 degrees', 'The room must stay >18 degrees'],
  ['The partner discount is $20', 'The partner discount is 20%'],
] as const;
const ORDERS = PAIRS.flatMap(([a, b]) => [[a, b], [b, a]] as const);
const [NEGATIVE, POSITIVE] = PAIRS[0];
const COMMA = 'Operating margin was 12%, in 2026';
const row = (n: number, claim: string) => `| ${n} | ${claim} | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |`;
const page = (rows: string[]) => `---\ntitle: Acme Example\ntype: company\n---\n# Acme Example\n\nA synthetic company.\n\n## Facts\n\n<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
${rows.join('\n')}\n<!--- gbrain:facts:end -->\n`;

for (const backend of testBackends()) describe(`forgetting or purging a claim leaves the one with another sign (${backend})`, () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-forget-signs-'));
  let engine: BrainEngine, close: () => Promise<void>;
  const inHome = (run: () => Promise<void>) => () => withEnv({ GBRAIN_HOME: home }, run);
  beforeAll(inHome(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
    await registerLocalWriter(engine, 'cli');
  }), 180_000);
  beforeEach(inHome(async () => {
    for (const table of ['facts', 'takes', 'fact_withdrawals', 'fact_purges', 'take_purges', 'page_purges', 'pages']) await engine.executeRaw(`DELETE FROM ${table}`);
    await importFromContent(engine, ENTITY, '---\ntitle: Acme Example\ntype: company\n---\n# Acme Example\n\nA synthetic company.\n', { noEmbed: true, sourceId: 'default' });
  }));
  afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); }, 60_000);

  const call = (name: string, params: Record<string, unknown>, remote = false) => operationsByName[name]!.handler(
    { engine, config: { engine: engine.kind }, remote, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never, params) as Promise<Record<string, any>>;
  const remember = (fact: string, remote = false) => call('remember', { fact, entity: ENTITY, visibility: 'world', provenance: 'the user said so' }, remote);
  const purge = async (id: unknown) => {
    const dry = await call('purge_fact', { id: Number(id), dry_run: true });
    return call('purge_fact', { id: Number(id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
  };
  const active = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL ORDER BY id')).map(r => r.fact);
  const recalled = async (remote = false) => ((await call('recall', { entity: ENTITY, limit: 50 }, remote)).facts as Array<{ fact: string }>).map(r => r.fact);
  const importFacts = async (...claims: string[]) => {
    await importFromContent(engine, ENTITY, page(claims.map((claim, i) => row(i + 1, claim))), { noEmbed: true, sourceId: 'default' });
    await runExtractFacts(engine, { slugs: [ENTITY] });
  };
  const saved = (fact: string, remote = false) => remember(fact, remote).then(r => r.status as string, (e: Error) => /fact_withdrawn|purged_content/.exec(`${(e as { code?: string }).code} ${e.message}`)?.[0] ?? e.message);

  for (const [gone, kept] of ORDERS) for (const remote of [false, true]) {
    test(`forget "${gone}" beside "${kept}"${remote ? ', by a remote agent' : ''}`, inHome(async () => {
      const { id } = await remember(gone, remote);
      await remember(kept, remote);
      expect(await call('forget', { id: String(id) }, remote)).toMatchObject({ expired: true });
      expect(await active()).toEqual([kept]);
      const facts = await recalled(remote);
      expect([facts.length, facts[0]!.includes(kept)]).toEqual([1, true]);
      expect(await saved(gone, remote)).toBe('fact_withdrawn');
      expect(await saved(kept, remote)).toBe('duplicate');
    }), 60_000);
    test(`"${kept}" can be saved after "${gone}" was forgotten${remote ? ', by a remote agent' : ''}`, inHome(async () => {
      const { id } = await remember(gone, remote);
      await call('forget', { id: String(id) }, remote);
      expect(await saved(kept, remote)).toBe('inserted');
      expect(await active()).toEqual([kept]);
    }), 60_000);
  }

  for (const [gone, kept] of ORDERS) test(`purge "${gone}" beside "${kept}"`, inHome(async () => {
    const { id } = await remember(gone);
    await remember(kept);
    expect(await purge(id)).toMatchObject({ state: 'committed' });
    expect(await active()).toEqual([kept]);
    expect(await engine.executeRaw('SELECT 1 FROM facts WHERE fact = $1', [gone])).toEqual([]);
    expect(await saved(gone)).toBe('purged_content');
    expect(await saved(gone, true)).toBe('purged_content');
    expect(await saved(kept)).toBe('duplicate');
  }), 60_000);

  test('both signs can be forgotten one after the other', inHome(async () => {
    const ids = [(await remember(NEGATIVE)).id, (await remember(POSITIVE)).id];
    for (const id of ids) expect(await call('forget', { id: String(id) })).toMatchObject({ expired: true });
    expect(await active()).toEqual([]);
    expect([await saved(NEGATIVE), await saved(POSITIVE)]).toEqual(['fact_withdrawn', 'fact_withdrawn']);
  }), 60_000);

  for (const [claim, recased] of [['The bond is rated BBB-', 'the bond is rated bbb-'], ['the loss was -usd 5 per seat', 'The loss was -USD 5 per seat']] as const) {
    test(`"${recased}" is still covered by the forget and the purge of "${claim}"`, inHome(async () => {
      await call('forget', { id: String((await remember(claim)).id) });
      expect(await saved(recased)).toBe('fact_withdrawn');
      await engine.executeRaw('DELETE FROM fact_withdrawals');
      await engine.executeRaw('DELETE FROM facts');
      await purge((await remember(claim)).id);
      expect(await saved(recased)).toBe('purged_content');
    }), 60_000);
  }

  test('a claim that differs only in a comma is still covered by the forget and the purge', inHome(async () => {
    await call('forget', { id: String((await remember(POSITIVE)).id) });
    expect(await saved(COMMA)).toBe('fact_withdrawn');
    await engine.executeRaw('DELETE FROM fact_withdrawals');
    await engine.executeRaw('DELETE FROM facts');
    await purge((await remember(POSITIVE)).id);
    expect(await saved(COMMA)).toBe('purged_content');
  }), 60_000);

  // Rows as every gbrain before v361 wrote them: without the signs, so nobody can say which of the two was meant.
  for (const version of ['', '_v1']) for (const claim of [NEGATIVE, POSITIVE]) test(`"${claim}" forgotten before the upgrade (fingerprint${version || ' v2'}) stays forgotten`, inHome(async () => {
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', $1, gbrain_fact_fingerprint${version}($2))`, [ENTITY, claim]);
    expect((await engine.executeRaw<{ marks: string }>('SELECT marks FROM fact_withdrawals'))[0]!.marks).toBe('*');
    // The older fingerprint kept the signs in its text, so it covers only its own claim, as before the upgrade.
    for (const again of version ? [claim] : [NEGATIVE, POSITIVE]) for (const remote of [false, true]) expect(await saved(again, remote)).toBe('fact_withdrawn');
    await importFacts(claim);
    expect(await active()).toEqual([]);
  }), 60_000);

  test('a claim purged before the upgrade stays purged with either sign', inHome(async () => {
    await engine.executeRaw(`INSERT INTO fact_purges(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1))`, [NEGATIVE]);
    for (const again of [NEGATIVE, POSITIVE]) for (const remote of [false, true]) expect(await saved(again, remote)).toBe('purged_content');
    await expect(engine.executeRaw(`INSERT INTO facts(source_id, fact, kind, visibility, source) VALUES ('default', $1, 'fact', 'world', 'test')`, [POSITIVE])).rejects.toThrow('purged_content');
  }), 60_000);

  test('a forget after the upgrade adds nothing beside a row from before it', inHome(async () => {
    const { id } = await remember(NEGATIVE);
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', $1, gbrain_fact_fingerprint($2))`, [ENTITY, NEGATIVE]);
    await call('forget', { id: String(id) });
    expect(await active()).toEqual([]);
    expect((await engine.executeRaw<{ marks: string }>('SELECT marks FROM fact_withdrawals')).map(r => r.marks)).toEqual(['*']);
  }), 60_000);

  // An older gbrain on the same database records a forget without the signs and takes a row with the fingerprint for "already forgotten".
  test('an older gbrain is refused where it would report a claim as forgotten and leave it on its page', inHome(async () => {
    await call('forget', { id: String((await remember(NEGATIVE)).id) });
    const older = (claim: string, subject = ENTITY) => engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, withdrawn_at)
      SELECT 'default', 'world', $1, gbrain_fact_fingerprint($2), now() ON CONFLICT DO NOTHING RETURNING fact_hash`, [subject, claim]);
    await expect(older(POSITIVE)).rejects.toThrow('writer_upgrade_required');
    expect(await saved(POSITIVE)).toBe('inserted');
    // A claim nobody forgot is kept for every spelling, and so is everything it already keeps.
    expect(await older('Alice Example keeps bees')).toHaveLength(1);
    expect(await older('Alice Example keeps bees')).toHaveLength(0);
    expect((await engine.executeRaw<{ marks: string }>(`SELECT marks FROM fact_withdrawals WHERE fact_hash = gbrain_fact_fingerprint('Alice Example keeps bees')`)).map(r => r.marks)).toEqual(['*']);
  }), 60_000);
});

const brainFor = (backend: string) => ({ setup: ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); },
  ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}) });
for (const backend of testBackends()) describe(`a page keeps the claim with another sign (${backend})`, () => {
  for (const how of ['forget', 'purge'] as const) for (const [gone, kept] of ORDERS.slice(0, 2)) {
    test(`${how} "${gone}" beside "${kept}", also when the page is saved again and its old file comes back`, () => managedBrain(async ({ engine, ctx, root }) => {
      const call = (name: string, params: Record<string, unknown>) => operationsByName[name]!.handler(ctx, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<Record<string, any>>;
      const active = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL ORDER BY id')).map(r => r.fact);
      const file = () => readFileSync(join(root, `${ENTITY}.md`), 'utf8');
      const save = async (content: string) => {
        const now = await engine.readPageSnapshot(ENTITY, { sourceId: 'default' });
        return call('put_page', { slug: ENTITY, content, ...(now ? { expected_revision: now.revision } : {}) });
      };
      await save(page([row(1, gone), row(2, kept)]));
      const before = file();
      expect(await active()).toEqual([gone, kept]);
      const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1', [gone]);
      if (how === 'forget') await call('forget', { id: String(id) });
      else {
        const dry = await call('purge_fact', { id: Number(id), dry_run: true });
        await call('purge_fact', { id: Number(id), confirm: dry.confirm_token, expected_revision: dry.expected_revision });
        // The purge rewrites the file afterwards, by an effect of its own.
        for (const until = performance.now() + testWaitMs(30_000); file().includes(`| ${gone} |`) && performance.now() < until; await Bun.sleep(50)) await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
      }
      expect(await active()).toEqual([kept]);
      expect([file().includes(`| ${kept} |`), file().includes(`| ${gone} |`)]).toEqual([true, false]);
      await save(file().replace('A synthetic company.', 'A synthetic company, checked again.'));
      expect(await active()).toEqual([kept]);
      expect([file().includes(`| ${kept} |`), file().includes(`| ${gone} |`)]).toEqual([true, false]);
      await save(before).catch(() => {});
      expect(await active()).toEqual([kept]);
      expect([file().includes(`| ${kept} |`), file().includes(`| ${gone} |`)]).toEqual([true, false]);
    }, brainFor(backend)), 120_000);
  }
});
