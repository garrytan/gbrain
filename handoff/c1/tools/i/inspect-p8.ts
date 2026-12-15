// Read-only inspector for the 3c(b) CLI probe: pages, chunks per page, embedded chunks, queued projection jobs.
import { loadConfig } from '/var/tmp/c1/wt-p8/src/core/config.ts';
import { createEngine } from '/var/tmp/c1/wt-p8/src/core/engine-factory.ts';

const config = loadConfig();
if (!config) throw new Error('no config');
const engine = await createEngine(config as never);
await engine.connect(config as never);
const pages = await engine.listPages({ limit: 1000 } as never);
const out: Record<string, unknown> = { engine: config.engine, pages: [] as unknown[] };
for (const p of [...pages].sort((a, b) => (a.slug < b.slug ? -1 : 1))) {
  let chunks: unknown;
  try {
    const cs = await engine.getChunks(p.slug);
    chunks = { n: cs.length, embedded: cs.filter((c) => c.embedded_at || c.embedding).length,
      sources: [...new Set(cs.map((c) => c.chunk_source))].sort() };
  } catch (e) { chunks = `REFUSED ${(e as { code?: string }).code} ${(e as Error).message.slice(0, 120)}`; }
  (out.pages as unknown[]).push({ slug: p.slug, type: p.type, body_storage: (p as { body_storage?: string }).body_storage ?? null, chunks });
}
try {
  if (config.engine === 'rust') {
    const store = await (engine as unknown as { storeFor(m: string): Promise<{ brain: Record<string, (...a: unknown[]) => unknown> }> }).storeFor('getChunks');
    const jobs = await store.brain.listQueuedPageProjections({ limit: 1000 }) as Array<Record<string, unknown>>;
    const preview = await store.brain.listProjectionDrainPreview(1000) as Array<Record<string, unknown>>;
    const anyWork = await store.brain.hasQueuedProjectionWork(true);
    out.jobs = { queued: jobs.map((j) => `${j.slug}`).sort(), drainPreview: preview.map((r) => `${r.slug}:${r.reason}`).sort(), hasQueuedProjectionWork: anyWork };
  } else {
    const rows = await engine.executeRaw<{ slug: string; reason: string }>('SELECT slug, reason FROM page_projection_jobs ORDER BY slug');
    out.jobs = { queued: rows.map((r) => r.slug), reasons: rows.map((r) => `${r.slug}:${r.reason}`) };
  }
} catch (e) { out.jobs = `REFUSED ${(e as { code?: string }).code} ${(e as Error).message.slice(0, 160)}`; }
try {
  if (config.engine === 'rust') out.facts = 'see recall output';
  else out.facts = await engine.executeRaw('SELECT count(*)::int AS n, count(embedding)::int AS embedded FROM facts');
} catch (e) { out.facts = `REFUSED ${(e as Error).message.slice(0, 120)}`; }
console.log(JSON.stringify(out, null, 1));
await engine.disconnect();
