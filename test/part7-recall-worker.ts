import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as caller from '../src/commands/recall.ts';
const engine = new PGLiteEngine();
const calls: unknown[][] = [];
const written: string[] = [];
try {
  await engine.connect({}); await engine.initSchema();
  await engine.executeRaw("INSERT INTO pages(slug, source_id, title, type, content_hash, knowledge_revision) VALUES ('people/alice-example', 'default', 'Alice Example', 'person', 'caller-hash', '00000000-0000-0000-0000-000000000001')");
  const fact = await engine.insertFact({ fact: 'Alice Example signed the lease renewal', entity_slug: 'people/alice-example', source: 'caller', kind: 'fact', visibility: 'world' }, { source_id: 'default' });
  await engine.executeRaw("UPDATE facts SET created_at='2026-01-02T03:04:05.000Z' WHERE id=$1", [fact.id]);
  {
    const intercepted = engine as unknown as Record<string, (...args: unknown[]) => unknown>;
    const original = intercepted.factsOrAliasesMayMatch.bind(engine);
    intercepted.factsOrAliasesMayMatch = async (...args: unknown[]) => { calls.push(args); return original(...args); };
  }
  // Freeze the wall clock the fact decay reads (effectiveConfidence's default `new Date()`), so the
  // frozen output hash is stable across days; created_at is pinned to 2026-01-02 in this worker.
  {
    const FIXED_NOW = Date.parse('2026-12-10T00:00:00.000Z');
    const RealDate = Date;
    class FrozenDate extends RealDate { constructor(...args: unknown[]) { super(...((args.length ? args : [FIXED_NOW]) as unknown as [])); } }
    FrozenDate.now = () => FIXED_NOW;
    (globalThis as { Date: typeof RealDate }).Date = FrozenDate as unknown as typeof RealDate;
  }
  const stdout = process.stdout.write.bind(process.stdout);
  const interceptedStdout = process.stdout as unknown as { write: (chunk: string | Uint8Array) => boolean };
  interceptedStdout.write = (chunk: string | Uint8Array) => { written.push(String(chunk)); return true; };
  try { await caller.runRecall(engine as never, ['Alice Example lease', '--json', '--source', 'default']); }
  finally { interceptedStdout.write = stdout; }
  console.log(`PART7_RECALL_CAPTURE:${JSON.stringify({ output: written.join(''), calls })}`);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await engine.disconnect().catch(() => {}); setTimeout(() => process.exit(process.exitCode ?? 0), 0); }
