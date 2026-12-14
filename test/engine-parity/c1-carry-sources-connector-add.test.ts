/**
 * C1 carry parity: `sources add` for the API-backed kinds (github, google, imessage, meetings, slack, apple-contacts,
 * published-works) through addSource (what the CLI handler and MCP `sources_add` call), on every arm (PGLite always;
 * Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each kind registers one source row (id, name, local_path, config) that reads back the same on every arm;
 *    a kind that records to the database keeps no directory (local_path NULL). A meetings directory that overlaps a
 *    registered source refuses `overlapping_path` and stores nothing. The owner-only kinds (imessage, apple-contacts)
 *    check the owner-only delete triggers after the insert without a failure line.
 *  - Regression: addSource's github and google paths and insertApiSource (src/core/sources-ops.ts) inserted the row
 *    through `executeRaw`, and the meetings, slack, apple-contacts and published-works paths read other source paths
 *    through `executeRaw`; the Rust engine refuses both, so every API-kind `sources add` on a Rust brain failed with
 *    `engine_capability_missing` and wrote nothing.
 *  - Why existing coverage misses it: the kind tests (meetings-source, slack-source, published-works-gates) run on
 *    PGLite only, and c1-carry-sources-add.test.ts adds only path sources.
 *  - Comparison: the row is compared as parsed JSON (key order is the jsonb store's order, not part of the contract);
 *    the SQL arms still send master's INSERT text and JSON.stringify(config) through insertPathSource.
 *  - Seam: none. Real engines and addSource; GBRAIN_HOME points at a temp folder for the managed-directory defaults, and
 *    the brain's `version` config is set to the latest schema version, as on a migrated brain.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addSource } from '../../src/core/sources-ops.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const { parityTest } = parityArms(testBackends());

let root = '';
let repo = '';
let caseNo = 0;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-c1-connector-add-'));
  repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.email=a@example.com', '-c', 'user.name=Example', 'commit', '-q', '--allow-empty', '-m', 'init']);
  writeFileSync(join(root, 'contacts.token'), 'example-token\n', { mode: 0o600 });
});
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

/** The engine, with every typed refusal recorded in `refused` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, refused: string[]): BrainEngine {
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
            refused.push(typeof args[0] === 'string' ? `${prop}: ${args[0].replace(/\s+/g, ' ').trim().slice(0, 48)}` : prop);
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

/** The temp root written as `<root>`, so the arms' folders compare equal. */
function rel<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).split(root).join('<root>')) as T;
}

/** The stored source as a user sees it: id, name, path and config; null when there is none. */
async function stored(engine: BrainEngine, id: string) {
  const row = await engine.getSource(id);
  if (!row) return null;
  const config = typeof row.config === 'string' ? JSON.parse(row.config) : row.config ?? {};
  return rel({ id: row.id, name: row.name, local_path: row.local_path ?? null, config });
}

/**
 * Adds the source under a fresh GBRAIN_HOME and returns the outcome (`ok` or the error code and message), the stderr
 * lines the add wrote, the typed refusals, and the stored row.
 */
async function add(raw: BrainEngine, opts: Parameters<typeof addSource>[1]) {
  // A migrated brain's schema version, so the owner-only kinds reach the delete-trigger check (a bare test brain has none).
  await raw.setConfig('version', String(LATEST_SCHEMA_VERSION));
  const refused: string[] = [];
  const engine = strict(raw, refused);
  const home = join(root, `home-${++caseNo}`);
  mkdirSync(home, { recursive: true });
  const lines: string[] = [];
  const write = spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as never);
  let outcome: unknown;
  try {
    outcome = await withEnv({ GBRAIN_HOME: home }, () => addSource(engine, opts)).then(
      () => 'ok', (e: unknown) => ({ code: (e as { code?: unknown }).code ?? null, message: rel((e as Error).message) }));
  } finally { write.mockRestore(); }
  return { outcome, stderr: rel(lines), refused, row: await stored(engine, opts.id) };
}

describe('c1 carry: sources add for the API-backed kinds', () => {
  parityTest('--kind github stores the github config and its folder', { methods: ['readSourceIdAndPath', 'insertPathSource', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const result = await add(raw, {
      id: 'gh', name: 'GitHub Example', federated: true,
      github: { tokenEnv: 'EXAMPLE_GH_TOKEN', handle: 'alice-example', scope: 'repos', repos: ['acme-example/widget-co'], dir: join(root, 'gh'), involvement: true },
    });
    expect(result.refused).toEqual([]);
    expect(result.outcome).toBe('ok');
    expect(result.row?.local_path).toBe('<root>/gh');
    return result;
  });

  parityTest('--kind google stores the google config and its folder', { methods: ['readSourceIdAndPath', 'insertPathSource', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const result = await add(raw, {
      id: 'gmail', federated: false,
      google: { account: 'alice@example.com', services: ['gmail', 'calendar'], historyDays: 30, dir: join(root, 'google'), access: 'env', tokenEnv: 'EXAMPLE_G_TOKEN' },
    });
    expect(result.refused).toEqual([]);
    expect(result.outcome).toBe('ok');
    expect(result.row?.local_path).toBe('<root>/google');
    return result;
  });

  parityTest('--kind imessage stores an owner-only source with no folder', { methods: ['readSourceIdAndPath', 'insertPathSource', 'getConfig', 'ownerOnlyMarkTriggers', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const result = await add(raw, { id: 'texts', imessage: { historyDays: 14 } });
    expect(result.refused).toEqual([]);
    expect(result.outcome).toBe('ok');
    expect(result.row?.local_path).toBeNull();
    expect(result.stderr).toEqual([]);
    return result;
  });

  parityTest('--kind meetings --record git stores the folder inside the checkout', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const result = await add(raw, { id: 'meet', meetings: { provider: 'fireflies', record: 'git', transcript: 'none', private: false, dir: join(repo, 'meetings') } });
    expect(result.refused).toEqual([]);
    expect(result.outcome).toBe('ok');
    expect(result.row?.local_path).toBe('<root>/repo/meetings');
    return result;
  });

  parityTest('a meetings folder that overlaps a registered source refuses and stores nothing', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const first = await add(raw, { id: 'meet', meetings: { provider: 'fireflies', record: 'git', transcript: 'none', private: false, dir: join(repo, 'meetings') } });
    mkdirSync(join(repo, 'meetings', 'inner'), { recursive: true });
    const second = await add(raw, { id: 'meet2', meetings: { provider: 'fireflies', record: 'git', transcript: 'none', private: false, dir: join(repo, 'meetings', 'inner') } });
    expect(first.outcome).toBe('ok');
    expect(second.refused).toEqual([]);
    expect((second.outcome as { code?: unknown }).code).toBe('overlapping_path');
    expect(second.row).toBeNull();
    return { first, second };
  });

  parityTest('--kind slack --record database stores the source with no folder', { methods: ['readSourceIdAndPath', 'insertPathSource', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const result = await add(raw, { id: 'chat', slack: { channels: ['CGENERAL01'], record: 'database', private: false } });
    expect(result.refused).toEqual([]);
    expect(result.outcome).toBe('ok');
    expect(result.row?.local_path).toBeNull();
    return result;
  });

  parityTest('--kind apple-contacts --record database stores an owner-only source with no folder', { methods: ['readSourceIdAndPath', 'insertPathSource', 'getConfig', 'ownerOnlyMarkTriggers', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    // An explicit choice: with none, apple-contacts (unlike the other connectors) takes the default-search choice, whose
    // access.serves read (src/core/access/serves.ts:30, journal lane) Rust refuses and the choice swallows.
    const result = await add(raw, { id: 'contacts', federated: false, appleContacts: { helperHost: '127.0.0.1', tokenFile: join(root, 'contacts.token'), record: 'database' } });
    expect(result.refused).toEqual([]);
    expect(result.outcome).toBe('ok');
    expect(result.row?.local_path).toBeNull();
    expect(result.stderr).toEqual([]);
    return result;
  });

  parityTest('--kind published-works --record database stores the source with no folder', { methods: ['readSourceIdAndPath', 'insertPathSource', 'readAddedSourceRow', 'getSource'] }, async (raw) => {
    const result = await add(raw, { id: 'works', publishedWorks: { record: 'database' } });
    expect(result.refused).toEqual([]);
    expect(result.outcome).toBe('ok');
    expect(result.row?.local_path).toBeNull();
    return result;
  });
});

// A served case that starts refusing changes this pin.
test('the Rust arm compares every case of this file', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-sources-connector-add.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 8, refused: 0, diverged: 0 });
});
