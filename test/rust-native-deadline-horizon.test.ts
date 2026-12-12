/**
 * A deadline the native binding cannot convert never aborts the process.
 *
 * Protects: beginTransaction's `deadlineAtMs` (and `age`) given a huge finite number (Number.MAX_VALUE, 1e22, 1e300)
 * by a direct addon caller. The deadline is capped at the same ten-year horizon `nativeDeadlineAt` gives the TypeScript
 * transaction paths, so the begin succeeds and the process lives, instead of `Duration::from_secs_f64` or the
 * `Instant` addition panicking on the JavaScript thread, outside the panic boundary, which aborts Bun (exit 134).
 * Regression it catches: an unbounded `Duration::from_secs_f64(ahead / 1000.0)` in gbrain-napi store_binding.rs
 * `instant_at`.
 * Not covered elsewhere: test/rust-timeline-native-args.test.ts covers other argument refusals; the TypeScript
 * paths cap the deadline before it reaches the addon, so only a direct caller reaches this.
 *
 * Each probe runs in a child process so the abort is a failed assertion (exit 134), not the end of the test run.
 * Needs the addon `bun run rust:build` writes and skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 or
 * GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const NAMED = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON;
const ADDON = NAMED && existsSync(NAMED) ? NAMED : BUILT;
const HAVE_ADDON = TARGET !== null && existsSync(ADDON);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${ADDON} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const CHILD = `
const { loadRustAddon } = await import(${JSON.stringify(join(import.meta.dir, '..', 'src/core/rust-engine/addon-loader.ts'))});
const { openRustEngine } = await import(${JSON.stringify(join(import.meta.dir, '..', 'src/core/rust-engine.ts'))});
const { mkdtempSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const options = JSON.parse(process.argv[1], (_k, v) => (v && typeof v === 'object' && '$num' in v ? Number(v.$num) : v));
const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ${JSON.stringify(ADDON)} } });
const dir = mkdtempSync(join(tmpdir(), 'gbrain-deadline-horizon-'));
const engine = openRustEngine({ addon, databasePath: dir });
await engine.connect({ engine: 'pglite', database_path: dir });
const { brain: outer } = await engine.storeFor('test');
const pool = new addon.Pool(1);
const tx = new addon.Brain(pool);
let outcome = 'resolved';
try {
  await tx.beginTransaction(outer, false, options);
  await tx.rollbackTransaction();
} catch (error) {
  outcome = 'rejected:' + (error && error.code) + ':' + (error && error.message);
}
await engine.disconnect();
rmSync(dir, { recursive: true, force: true });
console.log('SURVIVED ' + outcome);
`;

async function probe(options: Record<string, unknown>): Promise<{ code: number | null; out: string }> {
  // JSON cannot carry 1e300 as itself through every parser path; the child re-reads {$num: "..."} as a Number.
  const encoded = JSON.stringify(options, (_k, v) => (typeof v === 'number' ? { $num: String(v) } : v));
  const child = Bun.spawn([process.execPath, '--eval', CHILD, encoded], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env } });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out: `${out}${err.slice(0, 600)}` };
}

describe('a huge finite deadline or age at beginTransaction', () => {
  for (const deadlineAtMs of [Number.MAX_VALUE, 1e300, 1e22, 1e19]) {
    withAddon(`deadlineAtMs ${deadlineAtMs} begins the transaction and the process lives`, async () => {
      const { code, out } = await probe({ deadlineAtMs });
      expect({ code, out: out.trim().split('\\n').pop() }).toEqual({ code: 0, out: 'SURVIVED resolved' });
    }, 60_000);
  }
  withAddon('an optimistic begin with deadlineAtMs Number.MAX_VALUE answers (begun or refused) and the process lives', async () => {
    // Outside multi-user mode an optimistic begin is refused invalid_state; the deadline is read before that check.
    const { code, out } = await probe({ mode: 'optimistic', deadlineAtMs: Number.MAX_VALUE });
    expect({ code, answered: out.trim().split('\\n').pop()!.startsWith('SURVIVED ') }).toEqual({ code: 0, answered: true });
  }, 60_000);
  withAddon('deadlineAtMs Number.MAX_VALUE with age Number.MAX_VALUE, 1e300 or 2^64 lives', async () => {
    for (const age of [Number.MAX_VALUE, 1e300, 2 ** 64]) {
      const { code, out } = await probe({ deadlineAtMs: Number.MAX_VALUE, age });
      expect({ age, code, out: out.trim().split('\\n').pop() }).toEqual({ age, code: 0, out: 'SURVIVED resolved' });
    }
  }, 60_000);
  withAddon('a huge age alone begins the transaction and the process lives', async () => {
    for (const age of [Number.MAX_VALUE, 1e19, 2 ** 64]) {
      const { code, out } = await probe({ age });
      expect({ age, code, out: out.trim().split('\\n').pop() }).toEqual({ age, code: 0, out: 'SURVIVED resolved' });
    }
  }, 60_000);
});
