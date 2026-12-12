// Child of test/init-rust-disconnect.test.ts: runs initRust against a fake engine whose disconnect always throws.
//
// initRust sets up a database-only brain, so besides connect, initSchema, getStats and disconnect it reads the content
// setup members below. Each answer is what a real fresh Rust brain gave for that call (ids, timestamps and all), captured
// once by wrapping the real engine of an initRust run with these same options; the commit that added them names the
// capture. Config reads and writes go through one map seeded with that brain's config after initSchema. A member the
// fake does not define refuses with engine_capability_missing, as the real engine refuses executeRaw, so a new call from
// initRust shows up here instead of getting a silent default. An init that never calls disconnect reports that instead of
// its outcome, so skipping the disconnect fails both cases too.
import { initRust } from '../../src/commands/init-rust.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';

const mode = process.argv[2];
const BRAIN = 'c56f7844-7d2f-4a72-a294-568b31e15a41';
const INCARNATION = '272ee878-8765-4be9-a2fd-f42b81755645';
const config = new Map<string, string>();
let disconnected = false;
const defined: Record<string, unknown> = {
  kind: 'rust',
  connect: async () => {},
  readFreshContentDatabase: async () => true,
  initSchema: async () => {
    if (mode === 'primary') throw new Error('primary failure');
    config.set('trust.backfill_completed_at', '2026-12-12T07:43:31.602Z');
    config.set('version', '350');
    config.set('write_gate.scan_baseline', '{"until": {"facts": 0, "pages": 0, "takes": 0, "timeline_entries": 0}, "detector_version": 2}');
  },
  getConfig: async (key: string) => config.get(key) ?? null,
  setConfig: async (key: string, value: string) => { config.set(key, value); },
  getAllConfig: async () => Object.fromEntries([...config].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  listLocalPathSources: async () => [],
  listSourceRoutingRows: async () => [{ id: 'default', local_path: null, archived: false, config: { federated: true }, default_has_pages: false }],
  readWriterAdminState: async () => `{"brain": {"id": "${BRAIN}", "enabled": false, "mode_epoch": 1, "skill_bundles_enabled": false, "writer_protocol_floor": 1}, "hosts": null, "sources": [["default", "${INCARNATION}", false, null, null]], "bindings": null, "fallback": null, "worktrees": null, "legacy_locks": null}`,
  readContentSetupSource: async () => ({ id: 'default', incarnation: INCARNATION, local_path: null }),
  hasCompanyBrainReceipt: async () => false,
  readSourceIncarnation: async () => ({ config: { federated: true }, incarnation: INCARNATION }),
  readSourceState: async () => ({ incarnation: INCARNATION, archived: false, local_path: null, config: { federated: true } }),
  getStats: async () => ({ page_count: 0, chunk_count: 0, embedded_count: 0, link_count: 0, tag_count: 0, timeline_entry_count: 0, pages_by_type: {} }),
  disconnect: async () => { disconnected = true; throw new Error('disconnect failure'); },
};
const fake = new Proxy(defined, {
  get(target, key) {
    if (typeof key !== 'string' || key === 'then' || key in target) return Reflect.get(target, key);
    return async () => { throw capabilityMissing('raw_sql', key); };
  },
});
let result: string;
try {
  await initRust({ jsonOutput: true, customPath: process.argv[3], aiOpts: { noEmbedding: true }, apiKey: null, schemaPack: 'gbrain-base-v2',
    skipEmbedCheck: true, engineFactory: (async () => fake) as never });
  result = 'RESULT ok';
} catch (e) {
  result = `RESULT error: ${(e as Error).message}`;
}
process.stdout.write(`${disconnected ? result : 'RESULT disconnect was never called'}\n`);
