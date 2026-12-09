/**
 * The derived per-segment citation state (page_body_manifest.entry_state.cite, written by the
 * segmenter) must keep the segmented privacy guard's refusals without its cost: a remote
 * partial read of a segmented page whose citation sits in a region the read never returns is
 * still refused (body_hidden_citation), and the refusal — like every remote read — is decided
 * from bounded manifest metadata, not by streaming the body (a read costs what it returns).
 * A page whose every citation is readable keeps its remote reads.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../../src/core/operations.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { addMember } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { importFromFile } from '../../src/core/import-file.ts';
import { readPageBodyPolicy } from '../../src/core/page-body/limits.ts';
import { SEGMENT_MAX_BYTES } from '../../src/core/page-body/limits.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OWNER = 'derived-cite-owner';
const HIDDEN = 'notes/derived-private-source';
const VISIBLE = 'notes/derived-public-source';
const CITED = 'logs/derived-citation-page';
const SECRET = 'canary-derived-hidden-detail';

const getPage = operations.find(o => o.name === 'get_page')!;

/** About `bytes` of a log: a dated heading every ~16 KB, then plain lines; `closer` ends the body. */
function log(bytes: number, closer = ''): string {
  const parts: string[] = ['---\ntitle: Derived citation page\ntype: note\n---\n'];
  let size = parts[0]!.length;
  for (let day = 0; size < bytes; day++) {
    const head = `## Day ${day} 2024-${String(1 + (day % 12)).padStart(2, '0')}-${String(1 + (day % 28)).padStart(2, '0')}\n\n`;
    parts.push(head);
    size += head.length;
    for (let i = 0; i < 40 && size < bytes; i++) {
      const line = `- ${day}.${i} alice-example asked acme-example about the widget plan and the shipping date\n`;
      parts.push(line);
      size += line.length;
    }
  }
  return parts.join('') + closer;
}

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let dir: string;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({ engine: 'pglite' } as never);
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    await addMember(engine, OWNER);
    await setOwner(engine, OWNER);
    await engine.setConfig('pages.segmented_storage', 'on');
    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Derived private source', compiled_truth: 'private derived source', timeline: '', frontmatter: { readable_by: [OWNER] },
    }, { sourceId: 'default' });
    await engine.putPage(VISIBLE, { type: 'note', title: 'Derived public source', compiled_truth: 'public derived source', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    dir = mkdtempSync(join(tmpdir(), 'gb-derived-cite-'));
    const policy = await readPageBodyPolicy(engine);
    for (const [slug, closer] of [
      [CITED, `- **2026-12-01** | ${HIDDEN} — ${SECRET}\n`],
      [`${CITED}-visible`, `- **2026-12-01** | ${VISIBLE} — public derived citation\n`],
    ] as const) {
      const file = join(dir, `${slug.replace(/\//g, '-')}.md`);
      writeFileSync(file, log(1_500_000, closer));
      expect((await importFromFile(engine, file, `${slug}.md`, { noEmbed: true, bodyPolicy: policy })).status).toBe('imported');
    }
  }, 600_000);

  afterAll(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true });
  });

  const remote = (): OperationContext => ({ engine, config: {} as GBrainConfig, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true,
    transport: 'http', sourceId: 'default', auth: { token: 'fixture', clientId: 'derived-cite', principal: { kind: 'oauth_client', id: 'derived-cite' }, scopes: ['read'],
      sourceId: 'default', allowedSources: ['default'] } } as unknown as OperationContext);
  const call = async (slug: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
    await getPage.handler(remote(), { slug, ...params }) as Record<string, unknown>;
  /** The operation error's code, or '' when the call resolved. */
  const errorCode = async (slug: string, params: Record<string, unknown>): Promise<string> => {
    try { await call(slug, params); return ''; }
    catch (error) { return (error as { code?: string }).code ?? ''; }
  };
  /** Segment text bytes a call loads from storage (the call may refuse), after one warm-up call fills the view caches. */
  async function loaded(call: () => Promise<unknown>): Promise<number> {
    await call().catch(() => undefined);
    const original = (engine as PGLiteEngine).readSegmentTexts?.bind(engine);
    if (!original) return 0;
    let n = 0;
    (engine as PGLiteEngine).readSegmentTexts = async (sourceId: string, hashes: readonly Uint8Array[]) => {
      const texts = await original(sourceId, hashes);
      for (const text of texts.values()) n += text.byteLength;
      return texts;
    };
    try { await call().catch(() => undefined); } finally { (engine as PGLiteEngine).readSegmentTexts = original; }
    return n;
  }

  test(`a hidden citation outside the read region still refuses remote partial reads, from metadata alone (${kind})`, async () => {
    // The citation is the body's last line; neither an early window nor the first outline page returns it.
    for (const params of [{ body: 'outline' }, { body: 'window', bytes: { offset: 0, length: 40_000 } }]) {
      expect(await errorCode(CITED, params)).toBe('body_hidden_citation');
      // The refusal is decided from the manifest's derived state, not by streaming the body.
      expect(await loaded(() => call(CITED, params)) <= 2 * SEGMENT_MAX_BYTES).toBe(true);
    }
    // body:'none' is allowed but its tail digest stays withheld (the citation is in the tail), still from metadata alone.
    const none = await call(CITED, { body: 'none' });
    expect((none.size as Record<string, unknown>).tail_sha256).toBeUndefined();
    expect(await loaded(() => call(CITED, { body: 'none' })) <= 2 * SEGMENT_MAX_BYTES).toBe(true);
    expect(JSON.stringify(none).includes(SECRET)).toBe(false);
  }, 300_000);

  test(`a page whose citations are readable keeps its remote partial reads (${kind})`, async () => {
    for (const params of [{ body: 'outline' }, { body: 'window', bytes: { offset: 0, length: 40_000 } }, { body: 'none' }]) {
      const out = await call(`${CITED}-visible`, params);
      expect(out.error).toBeUndefined();
      expect(JSON.stringify(out).includes(SECRET)).toBe(false);
    }
    expect((await call(`${CITED}-visible`, { body: 'none' })).size).toHaveProperty('tail_sha256');
  }, 300_000);
}
