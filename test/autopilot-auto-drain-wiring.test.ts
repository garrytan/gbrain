/**
 * #1685 GAP D — autopilot auto-drain wiring regression guards.
 *
 * The submission is inline in the autopilot tick body, so these are
 * source-shape assertions (the proven `autopilot-*-wiring.test.ts` pattern).
 * The load-bearing one is CODEX #2: the idempotency key MUST carry a time slot,
 * else queue.add returns the first completed job forever and the source never
 * drains again.
 */
import { describe, test, expect } from 'bun:test';
import { surfaceFileSource, surfaceSource } from './helpers/source-surface.ts';

// W4 autopilot: containment reads the autopilot surface; positional spans name the module that holds the dispatch tick.
const SRC = surfaceSource('autopilot');
const DISPATCH_SRC = surfaceFileSource('autopilot', 'src/commands/autopilot-dispatch.ts');

describe('autopilot auto-drain wiring', () => {
  test('CODEX #2: idempotency key includes a UTC-day time slot (not static)', () => {
    expect(SRC).toContain('autopilot-extract-atoms-drain:${src.id}:${utcDay}');
    // A static key would be the regression — guard against the bare form.
    expect(SRC).not.toContain('`autopilot-extract-atoms-drain:${src.id}`');
  });

  test('CODEX #1: submits with allowProtectedSubmit', () => {
    expect(DISPATCH_SRC).toMatch(/extract-atoms-drain[\s\S]{0,800}allowProtectedSubmit: true/);
  });

  test('CODEX #3: enumerates sources and counts backlog per source', () => {
    expect(SRC).toContain('loadAllSources(engine)');
    expect(SRC).toContain('countExtractAtomsBacklog(engine, src.id)');
  });

  // #5028 (D6): the pack-declaration gate was removed on the daemon path; a
  // declaring pack does not make the daemon's cycles run extract_atoms.
  // Behavior pinned by test/autopilot-auto-drain-declared-pack-5028.test.ts.
  test('does not gate on the pack declaring extract_atoms (#5028)', () => {
    expect(SRC).not.toContain("packDeclaresPhase(engine, 'extract_atoms')");
  });

  test('gates on the enabled flag and a daily spend cap (DECISION 3C)', () => {
    expect(SRC).toContain('autopilot.auto_drain.enabled');
    expect(SRC).toContain('autopilot.auto_drain.max_usd_per_day');
    expect(SRC).toContain('maxJobsToday');
  });

  test('is Postgres-gated (PGLite has no worker surface)', () => {
    expect(DISPATCH_SRC).toMatch(/engine\.kind === 'postgres'[\s\S]{0,400}auto_drain/);
  });

  // issue #3218 (codex P1): with the handler now throwing on an
  // all-provider-failed batch, max_attempts:1 made the queue's retry policy
  // "dead-letter on the first failure, no backoff attempt" — regression-guard
  // against silently reverting to 1.
  test('issue #3218: submits with max_attempts 3 (not 1) so a retry can backoff before dead-lettering', () => {
    // lastIndexOf: the queue.add(...) call site itself (the earlier occurrence
    // is the unrelated created_at count query above it in the same function).
    const callSite = DISPATCH_SRC.lastIndexOf("'extract-atoms-drain'");
    const drainBlock = DISPATCH_SRC.slice(callSite, callSite + 900);
    expect(drainBlock).toContain('max_attempts: 3');
    expect(drainBlock).not.toContain('max_attempts: 1');
  });

  test('CODEX impl #4: no maxWaiting (it coalesces by name+queue, not source)', () => {
    // maxWaiting would return source A's waiting job for source B's submit,
    // never queuing B and over-counting the cap. The per-source idempotency key
    // is the dedup; a pre-check on it avoids counting idempotency-hit re-submits.
    const drainBlock = DISPATCH_SRC.slice(DISPATCH_SRC.indexOf("'extract-atoms-drain'"));
    expect(drainBlock.slice(0, 900)).not.toContain('maxWaiting');
    expect(SRC).toContain("WHERE name = 'extract-atoms-drain' AND idempotency_key IS NOT NULL AND (idempotency_key = $1 OR starts_with(idempotency_key, $2))");
  });
});
