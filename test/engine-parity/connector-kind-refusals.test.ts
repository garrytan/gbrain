/**
 * Engine parity: a managed sync of a connector kind the Rust engine does not serve yet (row 70a), on every engine arm
 * (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1, managed with
 * GBRAIN_TEST_RUST_MANAGED=1, multi-user with GBRAIN_TEST_RUST_MU_ARM=env|config).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on a managed Rust brain, a sync of each connector kind the Rust engine does not serve yet (the kinds
 *    persistence/connector-kind-stop.ts leaves out of its served set) refuses with `engine_capability_missing` that
 *    names the kind, its owner and its due date, before it asks the provider for anything and before it writes
 *    anything: the source row, the connector state and the source's pages are unchanged. On PGLite and Postgres the
 *    same sync reaches the provider. One case per unserved kind is the kind's stop pin; a kind's closing commit adds it
 *    to the served set, which removes its case here, and turns it into an end-to-end pin. The file goes with the last
 *    kind.
 *  - Regression: after row 70 named the GitHub connector statements, a managed Google, meetings or Slack sync on a Rust
 *    brain passed the sync start, asked its provider for data and only then refused at a raw-SQL site
 *    (persistence/connector-kind-stop.ts has the stop that runs first now).
 *  - Why existing coverage misses it: the connector suites run these kinds on PGLite and Postgres only, and the Rust
 *    connector parity files run GitHub only.
 *  - Seam: each provider is a stand-in that records every call and fails it (the Google one is the fetch function), so
 *    a call made before the refusal is counted. Real engines, real managed mode.
 */
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { parityArms } from './harness.ts';
import { withManagedConnectorBrain } from './managed-connector-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { googleConfig, options } from '../helpers/connector-fixture.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { ConnectorKind } from '../../src/core/persistence/connector-kinds.ts';
import { MANAGED_CONNECTOR_KIND_STOP, managedConnectorSyncMember, unservedManagedConnectorKinds } from '../../src/core/persistence/connector-kind-stop.ts';
import { syncRows } from '../../src/core/engine-sql/managed-sync-store.ts';
import { readManagedConnectorState } from '../../src/core/persistence/connector-state.ts';
import { runGoogleSync } from '../../src/core/google/google-source.ts';
import { parseGoogleSourceConfig } from '../../src/core/google/source-config.ts';
import { runSlackSync } from '../../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../../src/core/slack/source-config.ts';
import { runIMessageSync } from '../../src/core/imessage/imessage-source.ts';
import { parseIMessageSourceConfig } from '../../src/core/imessage/source-config.ts';
import { runAppleContactsSync } from '../../src/core/apple-contacts/apple-contacts-source.ts';
import { parseAppleContactsSourceConfig } from '../../src/core/apple-contacts/source-config.ts';

const { parityTest } = parityArms(testBackends());

const SOURCE = 'kind';

type UnservedKind = Exclude<ConnectorKind, 'github' | 'meetings'>;

/** Each unserved kind's registered config (`home` holds the Apple Contacts token file). */
const CONFIGS: Record<UnservedKind, (home: string) => Record<string, unknown>> = {
  google: () => googleConfig,
  slack: () => ({ kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database' }),
  imessage: () => ({ kind: 'imessage', federated: false }),
  'apple-contacts': (home) => ({ kind: 'apple-contacts', ac_helper_host: '127.0.0.1', ac_helper_port: 1, ac_token_file: join(home, 'helper-token'),
    owner_only: true, federated: false }),
};

/** A provider stand-in: every member call is recorded and fails. */
function recordingProvider(calls: string[]): never {
  return new Proxy({}, {
    get: (_target, member) => member === 'then' ? undefined : () => { calls.push(String(member)); throw new Error(`stand-in provider: ${String(member)}`); },
  }) as never;
}

/** Runs the managed sync of `kind` for source SOURCE with a recording provider. */
function syncOf(kind: UnservedKind, engine: BrainEngine, home: string, dir: string, calls: string[]): Promise<unknown> {
  const cfg = CONFIGS[kind](home);
  switch (kind) {
    case 'google': return runGoogleSync(engine, SOURCE, parseGoogleSourceConfig(cfg, dir), options,
      (async (url: string) => { calls.push(new URL(url).host); throw new Error('stand-in fetch'); }) as never);
    case 'slack': return runSlackSync(engine, SOURCE, parseSlackSourceConfig(cfg, dir), options, { api: recordingProvider(calls) });
    case 'imessage': return runIMessageSync(engine, SOURCE, parseIMessageSourceConfig(cfg), options, { helper: recordingProvider(calls) });
    case 'apple-contacts': return runAppleContactsSync(engine, SOURCE, parseAppleContactsSourceConfig(cfg), options, { helper: recordingProvider(calls) });
  }
}

/** What a refused sync must leave as it was: the source row, the connector state and the source's pages. */
async function sourceSnapshot(engine: BrainEngine) {
  const [source] = await syncRows<{ incarnation: unknown }>(engine, 'connector_source_row', [SOURCE]);
  const state = await readManagedConnectorState(engine, SOURCE, String(source!.incarnation));
  const pages = (await engine.listPages({ sourceId: SOURCE, limit: 100 })).map(p => p.slug);
  return { source, state, pages };
}

describe('engine parity: a managed sync of a connector kind the Rust engine does not serve refuses before any fetch', () => {
  test('the cases are the unserved kinds, no more and no fewer', () => {
    expect(Object.keys(CONFIGS)).toEqual(unservedManagedConnectorKinds());
  });

  for (const kind of unservedManagedConnectorKinds() as UnservedKind[]) {
    parityTest(`a managed ${kind} connector sync refuses on Rust before its provider is asked, and writes nothing`, {
      // Every arm reads the source's pages before and after the sync (sourceSnapshot). The source and state rows go
      // through syncRows, which is the runSyncStatement member only on Rust, so that member is not declared here.
      methods: ['listPages'], requires: 'raw_sql', timeout: 120_000,
    }, async (engine, backend) => withManagedConnectorBrain(engine, backend, SOURCE, CONFIGS[kind], async (home, dir) => {
      const calls: string[] = [];
      const before = await sourceSnapshot(engine);
      const outcome = await syncOf(kind, engine, home, dir, calls).then(() => null, (error: unknown) => error);
      if (backend !== 'rust') {
        // PGLite and Postgres reach the provider, so the Rust branch's zero calls are the stop's, not the stand-in's.
        expect({ kind, providerReached: calls.length > 0 }).toEqual({ kind, providerReached: true });
        return { kind, providerReached: true };
      }
      const refusal = outcome as { code?: string; detail?: string } | null;
      expect({ kind, code: refusal?.code, detail: refusal?.detail, providerCalls: calls, after: await sourceSnapshot(engine) }).toEqual({
        kind, code: 'engine_capability_missing',
        detail: `member=${managedConnectorSyncMember(kind)} capability=raw_sql outcome=none written=nothing owner="${MANAGED_CONNECTOR_KIND_STOP.owner}" due="${MANAGED_CONNECTOR_KIND_STOP.due}"`,
        providerCalls: [], after: before,
      });
      throw outcome;
    }));
  }
});
