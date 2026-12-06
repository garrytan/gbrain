/**
 * BrainEngine parity: a segmented page's body manifest (readManifest) and its stored per-segment derivations
 * (readSegmentDerivations), as a remote caller's operations reach them, over the served wire.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) both reads, called by a
 *    remote caller with no identity and by the remote member alice-example, answer what PGLite answers in process for the
 *    same caller, for an open and a private segmented page: the whole manifest, one region, the last rows, and the links
 *    derivations of every occurrence or of a chosen few.
 *  - Regression: a served answer that differs from the in-process one (a row missing or added, a byte range, hash or
 *    derivation state changed) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: segmented-callers, page-purge-sweep, derivation-sweep and fact-purge-sites call
 *    these members on the arm's own engine, and no served case calls them with a remote caller
 *    (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. The pages are written through the streamed segmented import and their links derivations through the
 *    segmented link session, as segmented-callers does; the reads run inside withRemoteCaller. Page and occurrence ids are
 *    per arm, so occurrences are named by their manifest order.
 */
import { afterAll, expect } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { makeResolver } from '../../src/core/link-extraction.ts';
import { readPageBodyPolicy } from '../../src/core/page-body/limits.ts';
import { openSegmentedLinkSession } from '../../src/core/page-body/segment-links.ts';
import { importStreamedMarkdownFile } from '../../src/core/page-body/streamed-import.ts';
import type { ManifestRow } from '../../src/core/page-body/types.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { conversationBody } from '../helpers/conversation-page.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const dir = mkdtempSync(join(tmpdir(), 'gbrain-parity-served-page-body-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A remote caller with no identity, and the member alice-example; privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** Import `body` under frontmatter through the streamed segmented path, then store its links derivations. */
async function segmented(engine: BrainEngine, backend: string, slug: string, body: string, extraFrontmatter: string): Promise<number> {
  const file = join(dir, `${backend}-${slug.replaceAll('/', '-')}.md`);
  writeFileSync(file, `---\ntype: note\ntitle: ${slug}\n${extraFrontmatter}---\n\n${body}\n`);
  const result = await importStreamedMarkdownFile(engine, file, `${slug}.md`, { noEmbed: true }, statSync(file), await readPageBodyPolicy(engine));
  expect(result.status).toBe('imported');
  const page = (await engine.getPage(slug))!;
  const target = { id: page.id, slug, source_id: 'default', type: page.type, frontmatter: page.frontmatter ?? {}, title: page.title };
  const opts = { globalBasename: false, lineGrammar: { enabled: true, allowUndeclaredTypes: false } };
  const session = await openSegmentedLinkSession(engine, target as never, makeResolver(engine, { mode: 'live', sourceId: 'default' }), opts);
  expect(session).not.toBeNull();
  await session!.targets(opts);
  await session!.finish({ ...opts, temporal: true, targetType: () => undefined } as never);
  return Number(page.id);
}

parityTest('a remote caller reads the body manifest and segment derivations of open and private segmented pages as the in-process read does', {
  methods: ['setConfig', 'getPage', 'readSegmentedPageHead', 'readManifest', 'readSegmentDerivations', 'storeSegmentDerivationsIfLive', 'readPageSnapshot'],
  timeout: 600_000,
}, async (engine: BrainEngine, backend) => {
  await engine.setConfig('pages.segmented_storage', 'on');
  const days = conversationBody(640 * 1024, { seed: 8 }).split('\n\n');
  const body = days.map((day, i) => (i % 40 === 0 ? `${day}\n\nMet [[people/alice-example]] and [[companies/acme-example]] about item ${i}.` : day)).join('\n\n');
  const ids = {
    open: await segmented(engine, backend, 'notes/derived-open', body, ''),
    priv: await segmented(engine, backend, 'notes/derived-zqprivmark', body, 'visibility: private\n'),
  };
  const missing = Math.max(ids.open, ids.priv) + 100_000;
  const read = async (as: As) => {
    const out: Record<string, unknown> = {};
    for (const [name, pageId] of Object.entries(ids)) {
      const manifest = await as(() => engine.readManifest(pageId));
      const order = new Map(manifest.map((row, i) => [Number(row.occurrenceId), i]));
      const rows = (list: ManifestRow[]) => list.map(({ pageId: _p, occurrenceId, sha256, ...rest }) => ({ at: order.get(Number(occurrenceId)) ?? -1, sha: hex(sha256), ...rest }));
      const derivations = async (opts?: Parameters<BrainEngine['readSegmentDerivations']>[1]) =>
        (await as(() => engine.readSegmentDerivations(pageId, opts)))
          .map(({ pageId: _p, occurrenceId, segmentSha256, contextHash, createdAt, updatedAt, ...rest }) => {
            expect(createdAt).toBeTruthy();
            expect(updatedAt).toBeTruthy();
            return { at: order.get(Number(occurrenceId)) ?? -1, sha: hex(segmentSha256), context: hex(contextHash), ...rest };
          })
          .sort((a, b) => a.at - b.at || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
      out[name] = {
        manifest: rows(manifest),
        truth: rows(await as(() => engine.readManifest(pageId, { region: 'truth' }))).length,
        timeline: rows(await as(() => engine.readManifest(pageId, { region: 'timeline' }))).length,
        last: rows(await as(() => engine.readManifest(pageId, { lastN: 2 }))),
        all: await derivations(),
        links: await derivations({ kind: 'links' }),
        chosen: await derivations({ kind: 'links', occurrenceIds: manifest.slice(0, 2).map(row => Number(row.occurrenceId)) }),
        noneChosen: await derivations({ occurrenceIds: [] }),
      };
    }
    out.missing = { manifest: await as(() => engine.readManifest(missing)), derivations: await as(() => engine.readSegmentDerivations(missing)) };
    return out;
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const open = answer.world.open as { manifest: unknown[]; links: unknown[] };
  expect(open.manifest.length).toBeGreaterThan(1);
  expect(open.links.length).toBe(open.manifest.length);
  return answer;
});
