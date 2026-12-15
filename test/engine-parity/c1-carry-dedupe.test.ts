/**
 * C1 carry parity: the duplicate-decision and company-link step every sync runs after its import
 * (src/core/entities/identity-decisions.ts syncIdentityDecisions, from commands/sync/perform.ts:76, and
 * src/core/entities/company-auto-link.ts autoLinkCompanies), on every arm (PGLite always; Postgres with DATABASE_URL;
 * Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a "same" decision recorded while one of its pages is missing is pending; the sync that imports the
 *    missing page reconciles it (both pages join the decision's group, 'dedupe:confirm', nothing pending). The same
 *    sync links two company pages in two sources that share a LinkedIn company page and their own site ('dedupe:auto',
 *    canonical the oldest), and fills the fingerprints of a "different" decision recorded before they were kept. The
 *    sync's own stderr says only "[dedupe] linked 1 and unlinked 0 company group(s) that share an id", the same line
 *    on every arm.
 *  - Regression: on Rust the step read the decisions through listIdentityDecisions, which had no store adapter, so it
 *    refused; the step swallowed it and printed "[dedupe] duplicate decisions were not reconciled after this sync" and
 *    "[dedupe] companies that share an id were not linked after this sync" on every sync. Nothing was reconciled or linked.
 *  - Direct reads: listEntityKeyRows (types, named keys, keyset paging, members, tokens, collapsed) and
 *    listIdentityDecisions (decisions in id order, pending, revision), row for row.
 *  - Token text (EMBER-c1-116 A): number values (1.0, 1e2, a 20-digit integer, 1e21, 0.5, an array) and the capitals
 *    U+0130 and U+212A match the same token forms on every arm. Rust printed 1e21 as 1e+21 and lowered U+0130 to two
 *    characters, so those tokens found no page on Rust only.
 *  - Why existing coverage misses it: test/entity-company-auto-link.test.ts and test/entity-dedupe-decisions.test.ts
 *    run on PGLite and Postgres only.
 *  - Seam: none. Real engines, real git folders, performSync.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addSource } from '../../src/core/sources-ops.ts';
import { performSync } from '../../src/commands/sync.ts';
import { decisionId } from '../../src/core/entities/identity-decisions.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const root = mkdtempSync(join(tmpdir(), 'gbrain-c1-dedupe-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A git folder with these files, committed. */
function folder(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'notes');
  return dir;
}

const page = (type: string, title: string, fm: Record<string, string>) =>
  `---\ntitle: ${title}\ntype: ${type}\n${Object.entries(fm).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n${title} notes.\n`;
const ACME = page('company', 'Acme Example', { linkedin: 'https://www.linkedin.com/company/acme-example/', website: 'https://acme-example.com' });
const ALICE = page('person', 'Alice Example', { email: 'alice@example.invalid' });
const BOB = page('person', 'Bob Sample', { email: 'bob@example.invalid', linkedin: 'https://www.linkedin.com/in/bob-sample/' });

/** A typed refusal a caller swallowed: the member, with the start of its statement for raw SQL, and the error. */
interface Refusal { at: string; error: unknown }

/** The engine, with every typed refusal recorded in `errors` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, errors: Refusal[]): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const note = (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
            errors.push({ at: typeof args[0] === 'string' ? `${prop}: ${args[0].replace(/\s+/g, ' ').trim().slice(0, 48)}` : prop, error });
          }
          throw error;
        };
        try {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result instanceof Promise ? result.catch(note) : result;
        } catch (error) { return note(error); }
      };
    },
  });
  return wrap(engine);
}

/** The `[dedupe]` lines a run printed to stderr. */
async function dedupeLines<T>(run: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const spy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  try {
    const value = await run();
    return { value, lines: lines.filter(l => l.includes('[dedupe]')) };
  } finally { spy.mockRestore(); }
}

async function sync(engine: BrainEngine, id: string) {
  const { value, lines } = await dedupeLines(() => performSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 }));
  return { status: value.status, added: value.added, lines };
}

/** Each entity page and the group it sits in (page ids, generations and creation times differ by arm). */
async function groups(engine: BrainEngine) {
  const rows = await engine.listEntityKeyRows({ types: ['company', 'person'], keys: [], limit: 100 });
  return rows.map(r => ({ page: `${r.source_id}:${r.slug}`, identity: r.identity }));
}

const ref = (source_id: string, slug: string) => ({ source_id, slug });
const decision = (verdict: 'same' | 'different', members: Array<{ source_id: string; slug: string }>, entity_id: string | null) => ({
  decision_id: decisionId(members), verdict, members, group_id: null, entity_id, canonical: verdict === 'same' ? members[0]! : null,
  decided_by: 'owner', decided_at: '2026-01-02T03:04:05.000Z', origin: 'database' as const, home_source_id: null, git_blob: null,
});

describe('c1 carry: the duplicate-decision and company-link step of a sync', () => {
  parityTest('a sync reconciles a pending "same" decision, links two companies that share an id and fills "different" fingerprints', { methods: ['insertPathSource', 'listIdentityDecisions', 'listEntityKeyRows', 'applyIdentityDecisions'], timeout: 120000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    const b = folder(`sync-b-${backend}`, { 'companies/acme-example.md': ACME, 'people/alice-example.md': ALICE, 'people/bob-sample.md': BOB });
    const c = folder(`sync-c-${backend}`, { 'companies/acme-example.md': ACME, 'people/alice-example.md': ALICE, 'people/bob-sample.md': BOB });
    await addSource(engine, { id: 'source-b', localPath: b, federated: true });
    await addSource(engine, { id: 'source-c', localPath: c, federated: true });
    const first = await sync(engine, 'source-b');
    const alice = [ref('source-b', 'people/alice-example'), ref('source-c', 'people/alice-example')];
    const bob = [ref('source-b', 'people/bob-sample'), ref('source-c', 'people/bob-sample')];
    await engine.applyIdentityDecisions({ upsert: [decision('same', alice, 'person/alice-example'), decision('different', bob, null)] });
    const pendingBefore = (await engine.listIdentityDecisions()).pending;
    const second = await sync(engine, 'source-c');
    const after = await engine.listIdentityDecisions();
    const result = {
      first, second, pendingBefore, pendingAfter: after.pending,
      evidence: after.decisions.map(d => ({ verdict: d.verdict, fingerprints: d.evidence?.length ?? 0 })),
      groups: await groups(engine),
    };
    const auto = `dedupe-auto/${decisionId([ref('source-b', 'companies/acme-example'), ref('source-c', 'companies/acme-example')])}`;
    expect(result.first).toEqual({ status: 'first_sync', added: 3, lines: [] });
    expect(result.second).toEqual({ status: 'first_sync', added: 3, lines: ['[dedupe] linked 1 and unlinked 0 company group(s) that share an id'] });
    expect(result.pendingBefore).toEqual([{ decision_id: decisionId(alice), source_id: 'source-c', slug: 'people/alice-example', reason: 'page_missing' }]);
    expect(result.pendingAfter).toEqual([]);
    expect(result.evidence).toEqual([{ verdict: 'different', fingerprints: 2 }, { verdict: 'same', fingerprints: 0 }]);
    expect(result.groups).toEqual([
      { page: 'source-b:companies/acme-example', identity: { entity_id: auto, established_by: 'dedupe:auto' } },
      { page: 'source-b:people/alice-example', identity: { entity_id: 'person/alice-example', established_by: 'dedupe:confirm' } },
      { page: 'source-b:people/bob-sample', identity: null },
      { page: 'source-c:companies/acme-example', identity: { entity_id: auto, established_by: 'dedupe:auto' } },
      { page: 'source-c:people/alice-example', identity: { entity_id: 'person/alice-example', established_by: 'dedupe:confirm' } },
      { page: 'source-c:people/bob-sample', identity: null },
    ]);
    expect(errors.map(e => e.at)).toEqual([]);
    return result;
  });

  parityTest('the duplicate finder and decision reads return the same rows', { methods: ['insertPathSource', 'listIdentityDecisions', 'listEntityKeyRows', 'applyIdentityDecisions'], timeout: 120000 }, async (raw, backend) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    const b = folder(`direct-b-${backend}`, {
      'companies/acme-example.md': ACME, 'people/alice-example.md': ALICE, 'people/bob-sample.md': BOB,
      'companies/widget-co.md': page('company', 'Widget Co', { website: 'https://widget-co.example', merged_into: 'companies/acme-example', dedupe_collapse: 'yes' }),
      'notes/plain.md': page('note', 'Plain', { email: 'alice@example.invalid' }),
    });
    await addSource(engine, { id: 'source-b', localPath: b, federated: true });
    await sync(engine, 'source-b');
    const view = (rows: Awaited<ReturnType<BrainEngine['listEntityKeyRows']>>) => rows.map(r => ({ source_id: r.source_id, slug: r.slug, title: r.title, type: r.type, keys: r.keys, identity: r.identity }));
    const types = ['company', 'person'];
    const keys = ['email', 'linkedin', 'website', 'absent'];
    const firstPage = await engine.listEntityKeyRows({ types, keys, limit: 2 });
    const reads = {
      all: view(await engine.listEntityKeyRows({ types, keys, limit: 100 })),
      firstPage: view(firstPage),
      nextPage: view(await engine.listEntityKeyRows({ types, keys, limit: 2, after: { source_id: firstPage[1]!.source_id, slug: firstPage[1]!.slug } })),
      members: view(await engine.listEntityKeyRows({ types, keys: ['email'], limit: 100, members: [ref('source-b', 'people/bob-sample'), ref('default', 'people/bob-sample')] })),
      tokens: view(await engine.listEntityKeyRows({ types, keys: ['linkedin'], limit: 100, tokens: { values: ['acme-example'], fields: ['linkedin'] } })),
      collapsed: view(await engine.listEntityKeyRows({ types, keys: ['merged_into'], limit: 100, collapsed: true })),
      none: view(await engine.listEntityKeyRows({ types: ['place'], keys, limit: 100 })),
      emptyDecisions: await engine.listIdentityDecisions(),
    };
    const alice = [ref('source-b', 'people/alice-example'), ref('source-c', 'people/alice-example')];
    const bob = [ref('source-b', 'people/bob-sample'), ref('source-c', 'people/bob-sample')];
    const written = await engine.applyIdentityDecisions({ upsert: [decision('same', alice, 'person/alice-example'), decision('different', bob, null)] });
    const decisions = await engine.listIdentityDecisions();
    const result = { ...reads, written, decisions };
    expect(result.all.map(r => r.slug)).toEqual(['companies/acme-example', 'people/alice-example', 'people/bob-sample']);
    expect(result.nextPage.map(r => r.slug)).toEqual(['people/bob-sample']);
    expect(result.collapsed.map(r => r.slug)).toEqual(['companies/widget-co']);
    expect(result.decisions.pending).toEqual([{ decision_id: decisionId(alice), source_id: 'source-c', slug: 'people/alice-example', reason: 'page_missing' }]);
    expect(errors.map(e => e.at)).toEqual([]);
    return result;
  });

  // EMBER-c1-116 A: the token forms of a number and of a letter whose lower case is not one ASCII letter. A JavaScript
  // number reaches every engine as JSON.stringify spells it; the token match reads the number's text and lower().
  parityTest('the duplicate finder reads number values and non-ASCII capitals as the same token forms', { methods: ['putPage', 'listEntityKeyRows'], timeout: 60000 }, async (raw) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    const values: Record<string, unknown> = {
      'n-one': 1.0, 'n-hundred': 1e2, 'n-large': 12345678901234567890, 'n-huge': 1e21, 'n-half': 0.5, 'n-array': [1e2, 'x'],
      'dotted-i': '\u0130STANBUL-example', 'kelvin': '\u212AELVIN-example',
    };
    for (const [slug, v] of Object.entries(values)) {
      await engine.putPage(`companies/${slug}`, { type: 'company', title: slug, compiled_truth: `${slug}.`, frontmatter: { employees: v } } as never);
    }
    const tokens = ['1', '1.0', '100', '100.0', '1e2', '12345678901234567000', '12345678901234567890', '1e+21', '1e21',
      '1000000000000000000000', '0.5', 'x', 'i\u0307stanbul-example', 'istanbul-example', '\u0130stanbul-example', 'kelvin-example', '\u212Aelvin-example'];
    const matched: Record<string, string[]> = {};
    for (const t of tokens) {
      const rows = await engine.listEntityKeyRows({ types: ['company'], keys: ['employees'], limit: 100, tokens: { values: [t], fields: ['employees'] } });
      matched[t] = rows.map(r => r.slug.replace('companies/', ''));
    }
    // Postgres spells a number as numeric text (100, 1000000000000000000000) and lower() maps one character to one
    // (İ to i, K to k); the Rust store printed 1e+21 and lowered İ to i plus a combining dot, so those tokens missed.
    expect({ huge: matched['1000000000000000000000'], large: matched['12345678901234567000'], i: matched['istanbul-example'], k: matched['kelvin-example'] })
      .toEqual({ huge: ['n-huge'], large: ['n-large'], i: ['dotted-i'], k: ['kelvin'] });
    expect(errors.map(e => e.at)).toEqual([]);
    return matched;
  });

  // EMBER-c1-116 B: an apply whose expectRevision is stale writes nothing and says stale, even when one of its
  // decisions also has a bad decided_at. Postgres checks the revision first (engine-sql/identity-decisions.ts:142).
  // Known gap on Rust until INIT: the carry store validates the upsert first and throws invalid_argument; part 8
  // (PR 11810, 6ebbcd9e5f) checks the revision first. rustKnownGap pins that one error and fails once Rust passes.
  parityTest('a stale apply with a bad decided_at says stale and writes nothing', {
    methods: ['putPage', 'applyIdentityDecisions', 'listIdentityDecisions'], timeout: 60000,
    rustKnownGap: { reason: 'INIT: part 8 (PR 11810) checks the revision before it validates decided_at', error: /^\[rust\] applyIdentityDecisions: decided_at is not a timestamp: not-a-date$/ },
  }, async (raw) => {
    const errors: Refusal[] = [];
    const engine = strict(raw, errors);
    for (const slug of ['people/alice-example', 'people/bob-example', 'people/carol-example']) {
      await engine.putPage(slug, { type: 'person', title: slug, compiled_truth: `${slug}.`, frontmatter: {} } as never);
    }
    const ref = (slug: string) => ({ source_id: 'default', slug });
    const decision = (decision_id: string, slugs: string[], decided_at: string) => ({
      decision_id, verdict: 'different' as const, members: slugs.map(ref), group_id: `dedupe/${decision_id}`, entity_id: null,
      canonical: null, decided_by: 'owner', decided_at, origin: 'database' as const, home_source_id: null, git_blob: null,
    });
    await engine.applyIdentityDecisions({ upsert: [decision('00000000000000b1', ['people/alice-example', 'people/bob-example'], '2026-11-18T00:00:00Z')] });
    const stale = (await engine.listIdentityDecisions()).revision;
    await engine.applyIdentityDecisions({ upsert: [decision('00000000000000b2', ['people/alice-example', 'people/carol-example'], '2026-11-19T00:00:00Z')] });
    const before = await engine.listIdentityDecisions();
    expect(before.revision).not.toBe(stale);
    const applied = await engine.applyIdentityDecisions({
      expectRevision: stale,
      upsert: [decision('00000000000000b3', ['people/bob-example', 'people/carol-example'], 'not-a-date')],
      remove: ['00000000000000b1'],
    });
    const after = await engine.listIdentityDecisions();
    expect({ applied, unchanged: after.revision === before.revision, ids: after.decisions.map(d => d.decision_id) })
      .toEqual({ applied: { upserted: 0, removed: 0, linked: 0, unlinked: 0, stale: true }, unchanged: true, ids: ['00000000000000b1', '00000000000000b2'] });
    expect(errors.map(e => e.at)).toEqual([]);
    return { applied, ids: after.decisions.map(d => d.decision_id) };
  });
});

// Three cases are compared on Rust: the sync reconciles, links and fills on every arm, the direct reads match row
// for row, and number and capital tokens match the same pages. A dedupe adapter that is reverted or starts refusing
// makes a case stop or fail, and changes this pin. The fourth case (EMBER-c1-116 B, stale apply) is a rustKnownGap until
// INIT brings part 8's fix; then its marker comes off, it is compared too, and this pin becomes 4.
test('the Rust arm compares all three dedupe cases', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-dedupe.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
});
