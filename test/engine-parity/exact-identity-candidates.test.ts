/**
 * Contract: the exact identity candidate read (whois, the owner identity and contact linking) answers the same rows on
 * every engine: each probe arm (title, slug basename, page alias, email, phone), the email-only mode, the
 * needs_rederive opt-in, a remote caller's quarantine and private-page filters, archived sources, the type filter, the
 * limit, and the (source_id, slug) byte order.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { ExactIdentityStatementOpts } from '../../src/core/engine-sql/exact-identity.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';

const { parityTest } = parityArms(testBackends());

const NO_PROBES = { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: [] };
const PEOPLE = { types: ['person'], per_source: [] };

async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, 'acme-b');
  await createSource(engine, backend, 'acme-old');
  const page = (slug: string, title: string, frontmatter: Record<string, unknown> = {}, sourceId = 'default', type = 'person') =>
    engine.putPage(slug, { type, title, compiled_truth: 'Synthetic page.', timeline: '', frontmatter } as never, { sourceId });
  await page('people/alice-example', 'Alice Example', { email: 'alice@acme-example.com' });
  await page('people/alice-example', 'Alice Example', { emails: ['alice@acme-example.com'] }, 'acme-b');
  await page('people/zed-example', 'Zed Example', { emails: 'zed@acme-example.com', phone: '+1 (555) 010-2000' });
  await page('people/bob-example', 'Bob Example', { phones: ['555-010-3000', 7] });
  await page('people/carol-example', 'CAROL Example', { aliases: ['Caz'] });
  await engine.setPageAliases('people/carol-example', 'default', ['caz example']);
  await page('people/dana-example', 'Dana Example', { quarantine: { reason: 'fixture' } });
  await page('people/erin-example', 'Erin Example', { visibility: 'private', email: 'erin@acme-example.com' });
  await page('people/marked-example', 'Marked Example', { email: 'marked@acme-example.com' });
  await page('notes/alice-example', 'Alice Example', {}, 'default', 'note');
  await page('people/old-example', 'Alice Example', { email: 'alice@acme-example.com' }, 'acme-old');
  await page('people/gone-example', 'Alice Example');
  await engine.softDeletePage('people/gone-example', { sourceId: 'default' });
  const marked = await engine.getPage('people/marked-example', { sourceId: 'default' });
  // The Rust engine does not yet build markNeedsRederive; the native store writes the same mark.
  if (backend === 'rust') {
    await (engine as RustEngine).openStore('listExactIdentityCandidates').brain
      .markNeedsRederive({ table: 'pages', ids: [String(marked!.id)], sourceId: 'default', requestId: null, reason: 'test', hiddenNow: [] });
  } else await engine.markNeedsRederive('pages', [String(marked!.id)], 'default', null, 'test', []);
  expect(await engine.archiveSource('acme-old', 24)).not.toBeNull();
}

/** Each row as `source:slug`, in the order the engine answered. */
async function read(engine: BrainEngine, opts: Partial<ExactIdentityStatementOpts>): Promise<string[]> {
  const rows = await engine.listExactIdentityCandidates({
    probes: NO_PROBES, sourceIds: ['default', 'acme-b', 'acme-old'], types: PEOPLE, limit: 50, ...opts,
  });
  return rows.map(r => `${r.source_id}:${r.slug}`);
}

parityTest('listExactIdentityCandidates answers every probe arm, filter and order alike', {
  methods: ['listExactIdentityCandidates', 'putPage', 'setPageAliases', 'softDeletePage', 'getPage', 'archiveSource'],
  timeout: 60_000,
}, async (engine, backend) => {
  await seed(engine, backend);
  const answers = {
    title: await read(engine, { probes: { ...NO_PROBES, titleKeys: ['carol example'], titleRaw: 'Alice EXAMPLE' } }),
    basename: await read(engine, { probes: { ...NO_PROBES, basenames: ['bob-example', 'zed-example'] } }),
    alias: await read(engine, { probes: { ...NO_PROBES, aliasKeys: ['caz example'] } }),
    email: await read(engine, { probes: { ...NO_PROBES, emails: ['alice@acme-example.com', 'zed@acme-example.com', 'marked@acme-example.com'] } }),
    phone: await read(engine, { probes: { ...NO_PROBES, phones: ['15550102000', '5550103000', '7'] } }),
    emailsOnly: await read(engine, { emailsOnly: true, probes: { ...NO_PROBES, titleRaw: 'Bob Example', basenames: ['carol-example'], phones: ['5550103000'], emails: ['zed@acme-example.com'] } }),
    includeMarked: await read(engine, { includeMarked: true, probes: { ...NO_PROBES, emails: ['marked@acme-example.com'] } }),
    notes: await read(engine, { types: { types: ['note'], per_source: [] }, probes: { ...NO_PROBES, titleRaw: 'alice example' } }),
    noTypes: await read(engine, { types: { types: [], per_source: [] }, probes: { ...NO_PROBES, titleRaw: 'alice example' } }),
    oneSource: await read(engine, { sourceIds: ['acme-b'], probes: { ...NO_PROBES, titleRaw: 'alice example' } }),
    limited: await read(engine, { limit: 2, probes: { ...NO_PROBES, basenames: ['alice-example', 'bob-example', 'zed-example'] } }),
    local: await read(engine, { probes: { ...NO_PROBES, basenames: ['dana-example', 'erin-example'] } }),
    remote: await read(engine, { remote: { excludePrivate: false }, probes: { ...NO_PROBES, basenames: ['dana-example', 'erin-example'] } }),
    remotePrivate: await withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, () =>
      read(engine, { remote: { excludePrivate: true }, probes: { ...NO_PROBES, basenames: ['dana-example', 'erin-example', 'bob-example'] } })),
  };
  expect(answers).toEqual({
    title: ['acme-b:people/alice-example', 'default:people/alice-example', 'default:people/carol-example'],
    basename: ['default:people/bob-example', 'default:people/zed-example'],
    alias: ['default:people/carol-example'],
    email: ['acme-b:people/alice-example', 'default:people/alice-example', 'default:people/zed-example'],
    phone: ['default:people/bob-example', 'default:people/zed-example'],
    emailsOnly: ['default:people/carol-example', 'default:people/zed-example'],
    includeMarked: ['default:people/marked-example'],
    notes: ['default:notes/alice-example'],
    noTypes: [],
    oneSource: ['acme-b:people/alice-example'],
    limited: ['acme-b:people/alice-example', 'default:people/alice-example'],
    local: ['default:people/dana-example', 'default:people/erin-example'],
    remote: ['default:people/erin-example'],
    remotePrivate: ['default:people/bob-example'],
  });
  const [row] = await engine.listExactIdentityCandidates({
    probes: { ...NO_PROBES, basenames: ['bob-example'] }, sourceIds: ['default'], types: PEOPLE, limit: 5,
  });
  expect(row).toEqual({
    slug: 'people/bob-example', source_id: 'default', title: 'Bob Example', type: 'person',
    email: null, emails: null, phone: null, phones: ['555-010-3000', 7], aliases: null,
  });
});
