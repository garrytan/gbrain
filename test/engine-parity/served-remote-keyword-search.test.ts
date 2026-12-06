/**
 * BrainEngine parity: the title trigram match a remote caller's reads reach, over the served wire: the page whose title is
 * nearest a name (findByTitleFuzzy, link resolution and entity resolution by name).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) findByTitleFuzzy, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller: for the title of an open, a private, a readers-only, another-source and a soft-deleted page; with and
 *    without a directory prefix, a threshold and a source; for a typo, a name nothing matches and an empty name.
 *  - Regression: a served answer that differs from the in-process one (a hidden page's slug named for a near title, a slug
 *    tie broken the other way, a similarity that drifts, a source scope ignored, a deleted page matched) fails the harness
 *    comparison; a refusal fails the case.
 *  - Why existing coverage misses it: links and title-fuzzy-unicode call findByTitleFuzzy on the arm's own engine, and no served
 *    case calls it with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv). searchKeywordChunks is not covered
 *    here.
 *  - Seam: none. Pages are written with putPage and sealChunks; the read runs inside withRemoteCaller with the arguments its
 *    production caller passes (link-extraction.ts: the name, a directory hint, 0.55, the source). The similarity is a float4
 *    score, rounded to three places so that the answer names the page and its closeness, not the last digit of an arm's float.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

parityTest('a remote caller finds the page with the nearest title as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'softDeletePage', 'findByTitleFuzzy'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  const titled = (slug: string, title: string, sourceId?: string) =>
    engine.putPage(slug, { type: 'note', title, compiled_truth: `${title} body.`, timeline: '', frontmatter: {} }, sourceId ? { sourceId } : undefined);
  await titled('people/maria-second', 'Maria Secondsource', 'second');
  await titled('notes/widget-tie-b', 'Widget Example');
  await titled('notes/widget-tie-a', 'Widget Example');
  await titled('notes/vanished-widget', 'Vanished Gadget Title');
  await engine.softDeletePage('notes/vanished-widget');
  const hit = (h: { slug: string; similarity: number } | null) => h && { slug: h.slug, similarity: Math.round(h.similarity * 1000) / 1000 };
  const names: Array<[string, string?, number?, string?]> = [
    ['Jane Doe'], ['Jane Doe', 'people', 0.55, 'default'], ['Jane Doee', 'people', 0.55],
    ['Jane Zqprivmark'], ['Jane Zqprivmark', 'people', 0.55, 'default'], ['Jane Zqprivmrk', undefined, 0.4],
    ['Jane Zqreadersmark'], ['Jane Zqreadersmark', 'people', 0.55, 'default'], ['Jane Zqreadersmrk', undefined, 0.4],
    ['Acme sync zqprivmark', 'meetings', 0.55], ['Globex Zqprivmark', 'companies', 0.55], ['Globex Zqreadersmark', 'companies', 0.55],
    ['Acme'], ['Acme', 'companies', 0.9], ['Acme', 'people', 0.9], ['Globex', undefined, 0.3],
    ['Maria Secondsource'], ['Maria Secondsource', undefined, 0.55, 'second'], ['Maria Secondsource', undefined, 0.55, 'default'],
    ['Widget Example'], ['Widget Exampl', 'notes', 0.55], ['Zed X', 'companies', 0.55], ['Zed X'],
    ['Vanished Gadget Title'], ['Vanished Gadget Title', undefined, 0.9, 'default'],
    ['Totally Unrelated Zebra'], ['Jane Doe', undefined, 0.55, 'absent'], ['Jane Doe', 'no-such-dir', 0.55], ['Jane Doe', undefined, 1.5], ['', undefined, 0.55],
  ];
  const read = async (as: As) => {
    const out: Record<string, unknown> = {};
    for (const [name, dir, min, source] of names) {
      const key = JSON.stringify([name, dir ?? null, min ?? null, source ?? null]);
      out[key] = hit(await as(() => engine.findByTitleFuzzy(name, dir, min, source)));
    }
    return out;
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  const world = answer.world as Record<string, { slug: string } | null>;
  expect(world[JSON.stringify(['Jane Doe', null, null, null])]?.slug).toBe('people/jane-doe');
  expect(world[JSON.stringify(['Maria Secondsource', null, 0.55, 'second'])]?.slug).toBe('people/maria-second');
  expect(world[JSON.stringify(['Totally Unrelated Zebra', null, null, null])]).toBeNull();
  return answer;
});
