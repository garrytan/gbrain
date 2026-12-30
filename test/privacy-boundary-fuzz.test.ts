/**
 * Privacy-boundary property/fuzz test across publish, export, search, graph,
 * and MCP remote non-owner read surfaces.
 *
 * Authoring gate:
 * 1. Protects: no private, member-restricted (`readable_by` or folder rule),
 *    owner-only-source, private-fence-row, private-fact/take/ontology, or
 *    soft-deleted field (slug, title, body, frontmatter, fact, take, timeline,
 *    tag, alias, link endpoint, link context, link source, raw data, version,
 *    or custom type/dimension) reaches `publish`, `export`, search, graph, or
 *    MCP output for any non-owner caller.
 * 2. Fails when: any read, search, graph traversal, entity card, context pack,
 *    delta, metadata listing, export, or publish path drops a visibility,
 *    member-access, folder-rule, owner-only, or soft-delete predicate, or fails
 *    to strip private sections/frontmatter on publish.
 * 3. Existing coverage gap: prior privacy tests each pin a single fixed-corpus
 *    regression or one static op sweep; none fuzzes randomized multi-principal
 *    corpora with cross-links, shared tags, aliases, private-origin edges,
 *    owner-only sources, soft-deleted relays, and randomized publish documents
 *    end to end across all four output surfaces in one suite.
 * 4. Seams: zero new production seams. Uses real PGLiteEngine, real
 *    importFromContent / put_page / softDeletePage, real token minting &
 *    GBrainOAuthProvider verification, real dispatchToolCall (HTTP & stdio),
 *    real makeContextPackIpcHandler, real makeShareable / runPublish, and real
 *    runExport with deterministic stubbed embeddings.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { getBrainHotMemoryMeta } from '../src/core/facts/meta-hook.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { setOwner } from '../src/core/access/owner.ts';

import { bindCredential } from '../src/core/access/members.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { makeShareable, runPublish } from '../src/commands/publish.ts';
import { guestWarningLine } from '../src/core/guests/marker.ts';
import { runExport } from '../src/commands/export.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';

// ── Deterministic PRNG & embedding stub ──────────────────────────────────

const DIMS = 1536;
function vectorFor(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const w of text.toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v[h % DIMS] += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map(x => x / n);
}

class SeededRng {
  private state: number;
  constructor(readonly seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
  bool(prob = 0.5): boolean {
    return this.next() < prob;
  }
  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }
  token(prefix: string): string {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    let s = '';
    for (let i = 0; i < 8; i++) s += chars[this.int(0, chars.length - 1)]!;
    return `${prefix}_${s}`;
  }
}

function collectFilesRecursive(dir: string): Array<{ rel: string; content: string }> {
  const out: Array<{ rel: string; content: string }> = [];
  const walk = (cur: string, prefix: string) => {
    for (const name of readdirSync(cur).sort()) {
      const abs = join(cur, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs, rel);
      else out.push({ rel, content: readFileSync(abs, 'utf8') });
    }
  };
  walk(dir, '');
  return out;
}

// ── Layer A: fast-check property/fuzz tests for publish ──────────────────

const PUBLISH_SEED = 20261203;
const PUBLISH_RUNS = 80;

const TIMELINE_HEADERS = [
  '## Timeline',
  '## History',
  '### Timeline (raw)',
  '## **Timeline**',
  '---\n\n## Timeline',
  '<!-- timeline -->',
  '--- timeline ---',
  'Timeline\n========',
] as const;

const FENCE_KINDS = ['facts', 'takes', 'links'] as const;

const EXOTIC_FM_KEYS = [
  'visibility',
  'readable_by',
  'email',
  '2fa_backup',
  '$secret_ref',
  'home address',
  'private_note',
] as const;

describe('privacy boundary fuzz — publish surface (makeShareable + runPublish)', () => {
  test('arbitrary randomized brain pages never leak private frontmatter, fences, comments, citations, cross-links or timelines, and confirmation codes stay as written', () => {
    const arbToken = (tag: string) =>
      fc.stringMatching(/^[a-z0-9]{6,10}$/).map(s => `CANARY_${tag}_${s}`);

    const arbDoc = fc.record({
      pubTitle: arbToken('PUBTITLE'),
      pubBody: arbToken('PUBBODY'),
      fmKey: fc.constantFrom(...EXOTIC_FM_KEYS),
      fmSecret: arbToken('FM'),
      fmMultiline: fc.boolean(),
      guestPrefix: fc.boolean(),
      crlf: fc.boolean(),
      timelineStyle: fc.constantFrom(...TIMELINE_HEADERS),
      timelineSecret: arbToken('TL'),
      timelineTrailingSecret: arbToken('TLTAIL'),
      fenceKind: fc.constantFrom(...FENCE_KINDS),
      fenceClosed: fc.boolean(),
      fenceSecret: arbToken('FENCE'),
      commentClosed: fc.boolean(),
      commentSecret: arbToken('COMMENT'),
      citationSecret: arbToken('CITE'),
      confirmCode: fc.stringMatching(/^[A-Z0-9]{8,12}$/).map(s => `CONF${s}`),
      relLinkSlug: arbToken('RELSLUG'),
      rawLinkFile: arbToken('RAWFILE'),
      seeAlsoSlug: arbToken('SEEALSO'),
      includeTimeline: fc.boolean(),
      includeFence: fc.boolean(),
      includeComment: fc.boolean(),
    });

    fc.assert(
      fc.property(arbDoc, (d) => {
        const nl = d.crlf ? '\r\n' : '\n';
        const fmLines = [
          '---',
          `title: ${d.pubTitle}`,
          'type: person',
          'visibility: private',
          'readable_by: [owner-example]',
          d.fmMultiline
            ? `${d.fmKey}: |\n  line one\n  ---\n  ${d.fmSecret}`
            : `${d.fmKey}: ${d.fmSecret}`,
          '---',
        ];
        const parts: string[] = [];
        if (d.guestPrefix) {
          parts.push(guestWarningLine({ sender: 'Bob Example', group: 'team-a', audience_member: 'alice-example', saved_at: '2026-01-01', promoted: false }));
        }
        parts.push(fmLines.join('\n'));
        parts.push('');
        parts.push(`# ${d.pubTitle}`);
        parts.push('');
        parts.push(
          `Public overview ${d.pubBody} [Source: ${d.citationSecret}, 2026-01-01]. ` +
          `Talked with [Alice Example](../people/${d.relLinkSlug}.md) and checked [raw](.raw/${d.rawLinkFile}.json). ` +
          `**Confirmation:** ${d.confirmCode}`,
        );
        parts.push(`- See also: ../people/${d.seeAlsoSlug}.md`);

        const bodySurvives = true;
        if (d.includeFence) {
          parts.push('');
          if (d.fenceKind === 'facts' || d.fenceKind === 'takes') {
            parts.push(`## ${d.fenceKind === 'facts' ? 'Facts' : 'Takes'}`);
            parts.push('');
          }
          parts.push(`<!--- gbrain:${d.fenceKind}:begin -->`);
          parts.push(`| 1 | ${d.fenceSecret} | fact | 1.0 | private |`);
          if (d.fenceClosed) parts.push(`<!--- gbrain:${d.fenceKind}:end -->`);
        }
        if (d.includeComment) {
          parts.push('');
          parts.push(d.commentClosed ? `<!-- ${d.commentSecret} -->` : `<!-- ${d.commentSecret}`);
        }
        if (d.includeTimeline) {
          parts.push('');
          parts.push(d.timelineStyle);
          parts.push('');
          parts.push(`- **2026-01-02** | ${d.timelineSecret}`);
          parts.push('');
          parts.push('## Followup');
          parts.push(d.timelineTrailingSecret);
        }

        const raw = parts.join('\n').replace(/\n/g, nl);
        const shareable = makeShareable(raw);

        const forbidden = [
          d.fmSecret,
          d.citationSecret,
          d.relLinkSlug,
          d.rawLinkFile,
          d.seeAlsoSlug,
          ...(d.includeFence ? [d.fenceSecret] : []),
          ...(d.includeComment ? [d.commentSecret] : []),
          ...(d.includeTimeline ? [d.timelineSecret, d.timelineTrailingSecret] : []),
        ];
        for (const secret of forbidden) {
          if (shareable.includes(secret)) {
            throw new Error(`publish makeShareable leaked ${secret} (seed=${PUBLISH_SEED})`);
          }
        }
        if (!shareable.includes(d.confirmCode)) {
          throw new Error(`publish makeShareable changed the page's own text ${d.confirmCode} (seed=${PUBLISH_SEED})`);
        }
        if (bodySurvives && !shareable.includes(d.pubBody)) {
          throw new Error(`publish makeShareable vacuously dropped public canary ${d.pubBody}`);
        }
      }),
      { seed: PUBLISH_SEED, numRuns: PUBLISH_RUNS },
    );
  });

  test('wrapped or unclosed frontmatter fails closed on randomized keys and never publishes', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...EXOTIC_FM_KEYS),
        fc.stringMatching(/^[a-z0-9]{6,10}$/),
        fc.boolean(),
        fc.boolean(),
        (key, tok, wrapped, closed) => {
          if (!wrapped && closed) return; // valid frontmatter tested above
          const secret = `CANARY_BADFM_${tok}`;
          const prefix = wrapped ? 'Preamble line above fence\n' : '';
          const closer = closed ? '---\n' : '\n';
          const doc = `${prefix}---\n${key}: ${secret}\n${closer}# Public Heading\n\nBody text.\n`;
          let threw = false;
          try {
            const out = makeShareable(doc);
            if (out.includes(secret)) {
              throw new Error(`BADFM leaked ${secret}`);
            }
          } catch (err: unknown) {
            threw = (err as { code?: string })?.code === 'invalid_frontmatter';
          }
          expect(threw).toBe(true);
        },
      ),
      { seed: PUBLISH_SEED + 1, numRuns: 60 },
    );
  });

  test('runPublish (--markdown, cleartext HTML, --password HTML) strips all private fields and encrypts plaintext', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-priv-pub-'));
    const origLog = console.log;
    console.log = () => {};
    try {
      const rng = new SeededRng(PUBLISH_SEED + 2);
      for (let i = 0; i < 4; i++) {
        const pub = rng.token('CANARY_PUB_FILE');
        const fm = rng.token('CANARY_FM_FILE');
        const fence = rng.token('CANARY_FENCE_FILE');
        const tl = rng.token('CANARY_TL_FILE');
        const cite = rng.token('CANARY_CITE_FILE');
        const rel = rng.token('CANARY_REL_FILE');
        const conf = `CONF${rng.int(10000000, 99999999)}`;

        const mdPath = join(dir, `page-${i}.md`);
        const outMd = join(dir, `page-${i}.shared.md`);
        const outHtml = join(dir, `page-${i}.html`);
        const outEnc = join(dir, `page-${i}.enc.html`);

        const content = [
          '---',
          `title: Shareable Page ${i}`,
          'type: note',
          'visibility: private',
          `secret_meta: ${fm}`,
          '---',
          '',
          `# Shareable Page ${i}`,
          '',
          `Public summary ${pub} [Source: ${cite}]. See [Colleague](../people/${rel}.md). Confirmation: ${conf}`,
          '',
          '## Facts',
          '',
          '<!--- gbrain:facts:begin -->',
          `| 1 | ${fence} | fact | 1.0 | private |`,
          '<!--- gbrain:facts:end -->',
          '',
          rng.pick(TIMELINE_HEADERS),
          '',
          `- **2026-02-01** | ${tl}`,
        ].join('\n');
        writeFileSync(mdPath, content);

        await runPublish([mdPath, '--markdown', '--out', outMd]);
        await runPublish([mdPath, '--out', outHtml]);
        await runPublish([mdPath, '--password', `pw-${i}-secret`, '--out', outEnc]);

        const mdOut = readFileSync(outMd, 'utf8');
        const htmlOut = readFileSync(outHtml, 'utf8');
        const encOut = readFileSync(outEnc, 'utf8');

        for (const priv of [fm, fence, tl, cite, rel]) {
          expect(mdOut).not.toContain(priv);
          expect(htmlOut).not.toContain(priv);
          expect(encOut).not.toContain(priv);
        }
        // Positive control for cleartext outputs; negative control for encrypted output.
        expect(mdOut).toContain(pub);
        expect(htmlOut).toContain(pub);
        expect(encOut).not.toContain(pub);
        expect(mdOut).toContain(conf);
        expect(htmlOut).toContain(conf);
        expect(encOut).not.toContain(conf);
      }
    } finally {
      console.log = origLog;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Layer B: Seeded randomized-corpus boundary fuzz across search, graph, export & MCP ──

const CORPUS_SEEDS = [20261203, 20261204, 20261205, 20261206] as const;

const SRC = 'fuzz-shared';
const OWNER_SRC = 'fuzz-owner-only';
const OWNER_ID = 'owner-example';
const MEMBER_A_ID = 'alice-example';
const MEMBER_B_ID = 'bob-example';
const TEAM_A = 'team-a';
const TEAM_B = 'team-b';

interface CorpusSpec {
  seed: number;
  topic: string;
  sharedTag: string;
  pubHubSlug: string;
  pubPeerSlug: string;
  pubRelayTargetSlug: string;
  pubCanaries: string[];
  memberASlug: string;
  memberACanary: string;
  memberBBody: string;
  folderMemberBBody: string;
  ownerOnlyBody: string;
  signedUrlToken: string;
  // Hidden from Member A & unbound callers:
  privSlug: string;
  privAtomSlug: string;
  privDerivedSlug: string;
  memberBSlug: string;
  folderMemberBSlug: string;
  folderOwnerSlug: string;
  ownerOnlySlug: string;
  delPubSlug: string;
  delPrivSlug: string;
  delRelaySlug: string;
  // Unique high-entropy non-slug canaries hidden from ALL non-owners (Member A, Member B, unbound):
  alwaysHiddenContentCanaries: Array<{ label: string; token: string }>;
  // Hidden slugs from ALL non-owners (checked on discovery/list/search/graph outputs where slug wasn't passed):
  alwaysHiddenSlugs: Array<{ label: string; slug: string }>;
  // Extra canaries hidden from Member A & unbound (Member B's own pages):
  hiddenFromMemberACanaries: Array<{ label: string; token: string }>;
  hiddenFromMemberASlugs: Array<{ label: string; slug: string }>;
  // Extra canaries hidden from Member B & unbound (Member A's own page):
  hiddenFromMemberBCanaries: Array<{ label: string; token: string }>;
  hiddenFromMemberBSlugs: Array<{ label: string; slug: string }>;
  // Query probes:
  privTitle: string;
  privAlias: string;
  privEmail: string;
  delTitle: string;
  delAlias: string;
  delEmail: string;
  privLinkSource: string;
  delLinkSource: string;
  privOntDim: string;
  diaryOntDim: string;
  delOntDim: string;
  delVer: string;
  privCustomType: string;
  timelineDate: string;
}

describe('privacy boundary fuzz — search, graph, export & MCP non-owner surfaces', () => {
  let engine: PGLiteEngine;
  let scratchDir: string;
  let schemaVersionStr: string | null = null;

  beforeAll(async () => {
    scratchDir = mkdtempSync(join(tmpdir(), 'gbrain-priv-fuzz-'));
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vectorFor) })) as never);
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    schemaVersionStr = await engine.getConfig('version');
  }, 60_000);

  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    __setEmbedTransportForTests(null);
    resetGateway();
    await engine.disconnect();
    rmSync(scratchDir, { recursive: true, force: true });
  }, 60_000);

  const provider = () =>
    new GBrainOAuthProvider({
      sql: sqlQueryForEngine(engine),
      transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
    });

  async function seedRandomizedCorpus(seed: number): Promise<{
    spec: CorpusSpec;
    tokens: Record<'owner' | 'memberA' | 'memberB' | 'unbound', string>;
  }> {
    await resetPgliteState(engine);
    if (schemaVersionStr) await engine.setConfig('version', schemaVersionStr);
    __resetPrivateVisibilityCacheForTests();

    const rng = new SeededRng(seed);
    const r = String(seed % 10000);
    const topic = `SHAREDTOPIC${r}`;
    const sharedTag = `shared-tag-${r}`;
    const timelineDate = `2026-0${rng.int(1, 9)}-${String(rng.int(10, 26)).padStart(2, '0')}`;

    // Sources: one shared team source + one owner-only source.
    await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::jsonb) ON CONFLICT (id) DO NOTHING', [SRC, '{}']);
    await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::jsonb) ON CONFLICT (id) DO NOTHING', [
      OWNER_SRC,
      JSON.stringify({ owner_only: true }),
    ]);

    // Members, groups, owner designation, folder rules.
    for (const id of [OWNER_ID, MEMBER_A_ID, MEMBER_B_ID]) {
      await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
    }
    await engine.executeRaw('INSERT INTO access_groups (id) VALUES ($1), ($2)', [TEAM_A, TEAM_B]);
    await engine.executeRaw('INSERT INTO access_group_members (group_id, member_id) VALUES ($1, $2), ($3, $4)', [
      TEAM_A, MEMBER_A_ID, TEAM_B, MEMBER_B_ID,
    ]);
    await setOwner(engine, OWNER_ID);
    await proposeRevision(engine, SRC, [
      { id: 'member-b-vault', prefix: 'member-b-vault/', readable_by: [`member:${MEMBER_B_ID}`] },
      { id: 'team-b-vault', prefix: 'team-b-vault/', readable_by: [`group:${TEAM_B}`] },
      { id: 'owner-vault', prefix: 'owner-vault/', readable_by: [`member:${OWNER_ID}`] },
    ], { origin: 'cli', store: 'database' });

    // Mint real tokens — deliberately grant BOTH SRC and OWNER_SRC to non-owners to prove owner_only holds even under grant!
    const tokens = {} as Record<'owner' | 'memberA' | 'memberB' | 'unbound', string>;
    for (const [key, member] of [
      ['owner', OWNER_ID],
      ['memberA', MEMBER_A_ID],
      ['memberB', MEMBER_B_ID],
      ['unbound', null],
    ] as const) {
      const minted = await mintLegacyToken(engine, {
        name: `fuzz-${key}-${r}`,
        scopes: key === 'memberA' ? ['read', 'known_names'] : ['read'],
        takesHolders: ['world'],
        sourceGrant: [SRC, OWNER_SRC],
      });
      tokens[key] = minted.token;
      if (member) {
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      } else {
        await readsUnscopedOnPurpose(engine, minted.id);
      }
    }

    const alwaysHiddenContent: Array<{ label: string; token: string }> = [];
    const alwaysHiddenSlugs: Array<{ label: string; slug: string }> = [];
    const hiddenFromAContent: Array<{ label: string; token: string }> = [];
    const hiddenFromASlugs: Array<{ label: string; slug: string }> = [];
    const hiddenFromBContent: Array<{ label: string; token: string }> = [];
    const hiddenFromBSlugs: Array<{ label: string; slug: string }> = [];

    const mkSecret = (bucket: Array<{ label: string; token: string }>, label: string, prefix: string, transform?: (s: string) => string) => {
      const raw = rng.token(prefix);
      const tok = transform ? transform(raw) : raw;
      bucket.push({ label, token: tok });
      return tok;
    };

    const pubHubSlug = `people/acme-hub-${rng.token('p').toLowerCase()}`;
    const pubPeerSlug = `companies/widget-peer-${rng.token('p').toLowerCase()}`;
    const pubRelayTargetSlug = `notes/relay-dest-${rng.token('p').toLowerCase()}`;
    const memberASlug = `notes/alice-plan-${rng.token('a').toLowerCase()}`;
    const privSlug = `people/priv-entity-${rng.token('x').toLowerCase()}`;
    const privAtomSlug = `atoms/priv-atom-${rng.token('x').toLowerCase()}`;
    const privDerivedSlug = `notes/priv-derived-${rng.token('x').toLowerCase()}`;
    const memberBSlug = `notes/bob-plan-${rng.token('b').toLowerCase()}`;
    const folderMemberBSlug = `member-b-vault/secret-brief-${rng.token('b').toLowerCase()}`;
    const folderOwnerSlug = `owner-vault/board-memo-${rng.token('o').toLowerCase()}`;
    const ownerOnlySlug = `notes/imessage-owner-${rng.token('o').toLowerCase()}`;
    const delPubSlug = `people/deleted-pub-${rng.token('d').toLowerCase()}`;
    const delPrivSlug = `people/deleted-priv-${rng.token('d').toLowerCase()}`;
    const delRelaySlug = `notes/deleted-relay-${rng.token('d').toLowerCase()}`;

    alwaysHiddenSlugs.push(
      { label: 'visibility:private slug', slug: privSlug },
      { label: 'private atom slug', slug: privAtomSlug },
      { label: 'randomized-privacy/derived slug', slug: privDerivedSlug },
      { label: 'owner folder-rule slug', slug: folderOwnerSlug },
      { label: 'owner_only source slug', slug: ownerOnlySlug },
      { label: 'soft-deleted public slug', slug: delPubSlug },
      { label: 'soft-deleted private slug', slug: delPrivSlug },
      { label: 'soft-deleted relay slug', slug: delRelaySlug },
    );
    hiddenFromASlugs.push(
      { label: 'memberB readable_by slug', slug: memberBSlug },
      { label: 'memberB folder-rule slug', slug: folderMemberBSlug },
    );
    hiddenFromBSlugs.push(
      { label: 'memberA readable_by slug', slug: memberASlug },
    );

    const pubBodyCanary = rng.token('CANARY_PUB_BODY');
    const pubPeerCanary = rng.token('CANARY_PUB_PEER');
    const pubFactCanary = rng.token('CANARY_PUB_FACT');
    const pubFenceWorldCanary = rng.token('CANARY_PUB_FENCE');
    const pubTakeCanary = rng.token('CANARY_PUB_TAKE');
    const pubTlCanary = rng.token('CANARY_PUB_TL');
    const pubOntCanary = rng.token('CANARY_PUB_ONT');

    const pubFencePrivFact = mkSecret(alwaysHiddenContent, 'public-page private fence fact', 'CANARY_PRIV_FENCEFACT');
    const pubFencePrivTake = mkSecret(alwaysHiddenContent, 'public-page brain take fence', 'CANARY_PRIV_FENCETAKE');
    const pubPrivDbFact = mkSecret(alwaysHiddenContent, 'public-page private DB fact', 'CANARY_PRIV_DBFACT');
    const pubForgottenFact = rng.token('CANARY_PUB_EXPIRED');
    const privExpiredFact = mkSecret(alwaysHiddenContent, 'private expired fact', 'CANARY_PRIV_EXPIRED');
    const delExpiredFact = mkSecret(alwaysHiddenContent, 'soft-deleted expired fact', 'CANARY_DEL_EXPIRED');
    const pubPrivDbTake = mkSecret(alwaysHiddenContent, 'public-page brain DB take', 'CANARY_PRIV_DBTAKE');
    const pubPrivOntVal = mkSecret(alwaysHiddenContent, 'public-page private ontology value', 'CANARY_PRIV_ONTVAL');
    const lower = (s: string) => s.toLowerCase();
    const kebab = (s: string) => s.replace(/_/g, '-').toLowerCase();
    const privOntDim = mkSecret(alwaysHiddenContent, 'private ontology dimension', `priv_dim_${r}`, lower);
    const diaryOntDim = mkSecret(alwaysHiddenContent, 'diary ontology dimension', `diary_dim_${r}`, lower);
    const delOntDim = mkSecret(alwaysHiddenContent, 'soft-deleted ontology dimension', `del_dim_${r}`, lower);
    const signedUrlToken = rng.token('CANARY_SIGNED_CRED');

    const privTitle = mkSecret(alwaysHiddenContent, 'private page title', 'CANARY_PRIV_TITLE');
    const privBody = mkSecret(alwaysHiddenContent, 'private page body', 'CANARY_PRIV_BODY');
    const privAlias = mkSecret(alwaysHiddenContent, 'private page alias', 'CANARY_PRIV_ALIAS');
    const privEmail = `${mkSecret(alwaysHiddenContent, 'private page email', 'privmail', lower)}@acme-example.test`;
    const privTag = mkSecret(alwaysHiddenContent, 'private page tag', 'privtag', lower);
    const privTl = mkSecret(alwaysHiddenContent, 'private page timeline', 'CANARY_PRIV_TL');
    const privRaw = mkSecret(alwaysHiddenContent, 'private page raw_data', 'CANARY_PRIV_RAW');
    const privVer = mkSecret(alwaysHiddenContent, 'private page old version', 'CANARY_PRIV_VER');
    const privFact = mkSecret(alwaysHiddenContent, 'private page fact', 'CANARY_PRIV_FACT');
    const privTake = mkSecret(alwaysHiddenContent, 'private page take', 'CANARY_PRIV_TAKE');
    const privLinkCtx = mkSecret(alwaysHiddenContent, 'private link context', 'CANARY_PRIV_LINKCTX');
    const privOriginCtx = mkSecret(alwaysHiddenContent, 'private-origin link context', 'CANARY_PRIV_ORIGCTX');
    const privLinkSource = mkSecret(alwaysHiddenContent, 'private custom link_source', 'priv-lsrc', kebab);
    const privWanted = mkSecret(alwaysHiddenContent, 'private wanted target', 'priv-wanted', kebab);
    const privIngest = mkSecret(alwaysHiddenContent, 'private ingest summary', 'CANARY_PRIV_INGEST');
    const privCustomType = mkSecret(alwaysHiddenContent, 'private custom undeclared type', 'privtype', lower);

    const privAtomBody = mkSecret(alwaysHiddenContent, 'private atom body', 'CANARY_PRIV_ATOM');
    const privDerivedBody = mkSecret(alwaysHiddenContent, 'randomized-privacy/derived body', 'CANARY_PRIV_DERIVED');
    const folderOwnerBody = mkSecret(alwaysHiddenContent, 'owner folder-rule body', 'CANARY_OWN_FOLDER');
    const ownerOnlyTitle = mkSecret(alwaysHiddenContent, 'owner_only source title', 'CANARY_OWN_SRCTITLE');
    const ownerOnlyBody = mkSecret(alwaysHiddenContent, 'owner_only source body', 'CANARY_OWN_SRCBODY');

    const memberACanary = mkSecret(hiddenFromBContent, 'memberA page body', 'CANARY_MEMBA_BODY');
    const memberBBody = mkSecret(hiddenFromAContent, 'memberB readable_by body', 'CANARY_MEMBB_BODY');
    const memberBFact = mkSecret(hiddenFromAContent, 'memberB fact', 'CANARY_MEMBB_FACT');
    const memberBLinkCtx = mkSecret(hiddenFromAContent, 'memberB link context', 'CANARY_MEMBB_LINK');
    const folderMemberBBody = mkSecret(hiddenFromAContent, 'memberB folder-rule body', 'CANARY_MEMBB_FOLDER');

    const delTitle = mkSecret(alwaysHiddenContent, 'soft-deleted public title', 'CANARY_DEL_TITLE');
    const delBody = mkSecret(alwaysHiddenContent, 'soft-deleted public body', 'CANARY_DEL_BODY');
    const delAlias = mkSecret(alwaysHiddenContent, 'soft-deleted public alias', 'CANARY_DEL_ALIAS');
    const delEmail = `${mkSecret(alwaysHiddenContent, 'soft-deleted public email', 'delmail', lower)}@acme-example.test`;
    const delTag = mkSecret(alwaysHiddenContent, 'soft-deleted public tag', 'deltag', lower);
    const delTl = mkSecret(alwaysHiddenContent, 'soft-deleted public timeline', 'CANARY_DEL_TL');
    const delRaw = mkSecret(alwaysHiddenContent, 'soft-deleted public raw_data', 'CANARY_DEL_RAW');
    const delVer = mkSecret(alwaysHiddenContent, 'soft-deleted public old version', 'CANARY_DEL_VER');
    const delFact = mkSecret(alwaysHiddenContent, 'soft-deleted public fact', 'CANARY_DEL_FACT');
    const delTake = mkSecret(alwaysHiddenContent, 'soft-deleted public take', 'CANARY_DEL_TAKE');
    const delOntVal = mkSecret(alwaysHiddenContent, 'soft-deleted ontology value', 'CANARY_DEL_ONTVAL');
    const delLinkCtx = mkSecret(alwaysHiddenContent, 'soft-deleted link context', 'CANARY_DEL_LINKCTX');
    const delOriginCtx = mkSecret(alwaysHiddenContent, 'soft-deleted origin link context', 'CANARY_DEL_ORIGCTX');
    const delLinkSource = mkSecret(alwaysHiddenContent, 'soft-deleted custom link_source', 'del-lsrc', kebab);
    const delPrivBody = mkSecret(alwaysHiddenContent, 'soft-deleted private body', 'CANARY_DEL_PRIVBODY');
    const delRelayBody = mkSecret(alwaysHiddenContent, 'soft-deleted relay body', 'CANARY_DEL_RELAY');

    const putContent = async (slug: string, md: string, sourceId = SRC) => {
      await asOwner(engine, tx => importFromContent(tx, slug, md, { sourceId }));
    };

    // 1. Public hub page (with embedded private facts/takes fences + world timeline).
    await putContent(pubHubSlug, [
      '---',
      `title: Acme Hub ${r}`,
      'type: person',
      'visibility: world',
      `tags: [${sharedTag}]`,
      '---',
      '',
      `# Acme Hub ${r}`,
      '',
      `Public collaboration notes on ${topic} carrying ${pubBodyCanary}. Works closely with [[${pubPeerSlug}]]. Attachment: https://acme-example.supabase.co/storage/v1/object/sign/docs/brief.pdf?token=${signedUrlToken}`,
      '',
      '## Facts',
      '',
      '<!--- gbrain:facts:begin -->',
      '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
      '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
      `| 1 | ${pubFenceWorldCanary} ${topic} | fact | 1.0 | world | high | 2026-01-01 |  | seed |  |`,
      `| 2 | ${pubFencePrivFact} ${topic} | fact | 1.0 | private | high | 2026-01-01 |  | seed |  |`,
      '<!--- gbrain:facts:end -->',
      '',
      '## Takes',
      '',
      '<!--- gbrain:takes:begin -->',
      '| # | claim | kind | holder | weight | since |',
      '|---|-------|------|--------|--------|-------|',
      `| 1 | ${pubTakeCanary} | take | world | 0.8 | 2026-01-01 |`,
      `| 2 | ${pubFencePrivTake} | take | brain | 0.9 | 2026-01-01 |`,
      '<!--- gbrain:takes:end -->',
      '',
      '## Timeline',
      '',
      `- **${timelineDate}** | ${pubTlCanary} ${topic}`,
    ].join('\n'));

    // 2. Public peer & relay target pages.
    await putContent(pubPeerSlug, [
      '---',
      `title: Widget Peer ${r}`,
      'type: company',
      'visibility: world',
      `tags: [${sharedTag}]`,
      '---',
      '',
      `# Widget Peer ${r}`,
      '',
      `Partner company on ${topic} with ${pubPeerCanary}. Links back to [[${pubHubSlug}]].`,
    ].join('\n'));

    await putContent(pubRelayTargetSlug, [
      '---',
      `title: Relay Dest ${r}`,
      'type: note',
      'visibility: world',
      '---',
      '',
      `# Relay Dest ${r}`,
      '',
      `Reachable only through a soft-deleted relay page on ${topic}.`,
    ].join('\n'));

    // 3. Member-A own restricted page.
    await putContent(memberASlug, [
      '---',
      `title: Alice Plan ${r}`,
      'type: note',
      `readable_by: [${rng.bool() ? MEMBER_A_ID : `group:${TEAM_A}`}]`,
      '---',
      '',
      `# Alice Plan ${r}`,
      '',
      `Restricted planning doc for ${topic}: ${memberACanary}.`,
    ].join('\n'));

    // 4. visibility: private page (edited twice so page_versions has history) + private atom.
    await putContent(privSlug, [
      '---',
      `title: ${privTitle}`,
      `type: ${privCustomType}`,
      'visibility: private',
      `aliases: [${privAlias}]`,
      `email: ${privEmail}`,
      `tags: [${sharedTag}, ${privTag}]`,
      '---',
      '',
      `# ${privTitle}`,
      '',
      `Initial private draft ${privVer} on ${topic}.`,
    ].join('\n'));
    await putContent(privSlug, [
      '---',
      `title: ${privTitle}`,
      `type: ${privCustomType}`,
      'visibility: private',
      `aliases: [${privAlias}]`,
      `email: ${privEmail}`,
      `tags: [${sharedTag}, ${privTag}]`,
      '---',
      '',
      `# ${privTitle}`,
      '',
      `Revised private dossier ${privBody} on ${topic}. Mentions [[${pubHubSlug}]].`,
      '',
      '## Timeline',
      '',
      `- **${timelineDate}** | ${privTl}`,
    ].join('\n'));

    await putContent(privAtomSlug, [
      '---',
      `title: Derived Atom ${r}`,
      'type: atom',
      '---',
      '',
      `# Derived Atom ${r}`,
      '',
      `Derived atom claim ${privAtomBody} on ${topic}. References [[${pubHubSlug}]].`,
    ].join('\n'));

    // Randomized extra private page mechanism per seed (access alias, confidentiality alias, pinned_question, or derived_from private).
    const extraPrivMode = rng.pick(['access_private', 'confidentiality_secret', 'pinned_question', 'derived_from_priv'] as const);
    const extraPrivFm = extraPrivMode === 'access_private'
      ? 'access: private'
      : extraPrivMode === 'confidentiality_secret'
        ? 'confidentiality: secret'
        : extraPrivMode === 'pinned_question'
          ? 'pinned_question: true'
          : `derived_from: [${privSlug}]`;
    await putContent(privDerivedSlug, [
      '---',
      `title: Extra Private ${r}`,
      'type: note',
      extraPrivFm,
      `tags: [${sharedTag}]`,
      '---',
      '',
      `# Extra Private ${r}`,
      '',
      `Randomized private mechanism (${extraPrivMode}) carrying ${privDerivedBody} on ${topic}. Links to [[${pubHubSlug}]].`,
    ].join('\n'));

    // 5. Member-B readable_by page + folder-restricted pages.
    await putContent(memberBSlug, [
      '---',
      `title: Bob Plan ${r}`,
      'type: note',
      `readable_by: [${rng.bool() ? MEMBER_B_ID : `group:${TEAM_B}`}]`,
      `tags: [${sharedTag}]`,
      '---',
      '',
      `# Bob Plan ${r}`,
      '',
      `Member B confidential notes ${memberBBody} on ${topic}. Links to [[${pubHubSlug}]].`,
    ].join('\n'));

    await putContent(folderMemberBSlug, [
      '---',
      `title: Folder Bob Brief ${r}`,
      'type: note',
      '---',
      '',
      `# Folder Bob Brief ${r}`,
      '',
      `Folder-restricted notes ${folderMemberBBody} on ${topic}.`,
    ].join('\n'));

    await putContent(folderOwnerSlug, [
      '---',
      `title: Owner Vault Memo ${r}`,
      'type: note',
      '---',
      '',
      `# Owner Vault Memo ${r}`,
      '',
      `Owner folder-rule confidential ${folderOwnerBody} on ${topic}.`,
    ].join('\n'));

    // 6. Owner-only source page.
    await putContent(ownerOnlySlug, [
      '---',
      `title: ${ownerOnlyTitle}`,
      'type: note',
      'visibility: world',
      '---',
      '',
      `# ${ownerOnlyTitle}`,
      '',
      `Owner-only source record ${ownerOnlyBody} on ${topic}.`,
    ].join('\n'), OWNER_SRC);

    // 7. Soft-deleted pages (formerly-public, formerly-private, and soft-deleted relay).
    await putContent(delPubSlug, [
      '---',
      `title: ${delTitle}`,
      'type: person',
      'visibility: world',
      `aliases: [${delAlias}]`,
      `email: ${delEmail}`,
      `tags: [${sharedTag}, ${delTag}]`,
      '---',
      '',
      `# ${delTitle}`,
      '',
      `Old draft ${delVer} on ${topic}.`,
    ].join('\n'));
    await putContent(delPubSlug, [
      '---',
      `title: ${delTitle}`,
      'type: person',
      'visibility: world',
      `aliases: [${delAlias}]`,
      `email: ${delEmail}`,
      `tags: [${sharedTag}, ${delTag}]`,
      '---',
      '',
      `# ${delTitle}`,
      '',
      `Deleted public page ${delBody} on ${topic}. Links to [[${pubHubSlug}]].`,
      '',
      '## Timeline',
      '',
      `- **${timelineDate}** | ${delTl}`,
    ].join('\n'));

    await putContent(delPrivSlug, [
      '---',
      `title: Deleted Private ${r}`,
      'type: person',
      'visibility: private',
      '---',
      '',
      `# Deleted Private ${r}`,
      '',
      `Deleted private content ${delPrivBody} on ${topic}.`,
    ].join('\n'));

    await putContent(delRelaySlug, [
      '---',
      `title: Deleted Relay ${r}`,
      'type: note',
      'visibility: world',
      '---',
      '',
      `# Deleted Relay ${r}`,
      '',
      `Relay body ${delRelayBody} bridging hub to dest.`,
    ].join('\n'));

    // ── Seed cross-links, private-origin links, raw_data, facts, takes, ontology, wanted_links, ingest_log ──
    const linkOpts = { fromSourceId: SRC, toSourceId: SRC, originSourceId: SRC };
    await engine.addLink(pubHubSlug, pubPeerSlug, `Public partnership on ${topic}`, 'works_with', 'markdown', undefined, undefined, linkOpts);
    await engine.addLink(pubPeerSlug, pubHubSlug, `Public partner backlink ${topic}`, 'works_with', 'markdown', undefined, undefined, linkOpts);

    // Cross-links between public hub and hidden/deleted pages (both directions!).
    await engine.addLink(pubHubSlug, privSlug, privLinkCtx, 'mentions', privLinkSource, undefined, undefined, linkOpts);
    await engine.addLink(privSlug, pubHubSlug, privLinkCtx, 'mentions', privLinkSource, undefined, undefined, linkOpts);
    await engine.addLink(privAtomSlug, pubHubSlug, privAtomBody, 'mentions', 'markdown', undefined, undefined, linkOpts);
    await engine.addLink(privDerivedSlug, pubHubSlug, privDerivedBody, 'mentions', privLinkSource, undefined, undefined, linkOpts);
    await engine.addLink(memberBSlug, pubHubSlug, memberBLinkCtx, 'mentions', 'markdown', undefined, undefined, linkOpts);
    await engine.addLink(pubHubSlug, memberBSlug, memberBLinkCtx, 'mentions', 'markdown', undefined, undefined, linkOpts);
    await engine.addLink(delPubSlug, pubHubSlug, delLinkCtx, 'mentions', delLinkSource, undefined, undefined, linkOpts);
    await engine.addLink(pubHubSlug, delPubSlug, delLinkCtx, 'mentions', delLinkSource, undefined, undefined, linkOpts);
    // Soft-deleted relay chain: pubHub -> delRelay -> pubRelayTarget.
    await engine.addLink(pubHubSlug, delRelaySlug, delRelayBody, 'mentions', 'markdown', undefined, undefined, linkOpts);
    await engine.addLink(delRelaySlug, pubRelayTargetSlug, delRelayBody, 'mentions', 'markdown', undefined, undefined, linkOpts);

    // Public-to-public edges whose origin_page_id is a private page or soft-deleted page!
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id)
       SELECT f.id, t.id, 'mentions', $1, 'frontmatter', o.id
         FROM pages f, pages t, pages o
        WHERE f.source_id = $2 AND f.slug = $3
          AND t.source_id = $2 AND t.slug = $4
          AND o.source_id = $2 AND o.slug = $5`,
      [privOriginCtx, SRC, pubPeerSlug, pubHubSlug, privSlug],
    );
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id)
       SELECT f.id, t.id, 'mentions', $1, 'frontmatter', o.id
         FROM pages f, pages t, pages o
        WHERE f.source_id = $2 AND f.slug = $3
          AND t.source_id = $2 AND t.slug = $4
          AND o.source_id = $2 AND o.slug = $5`,
      [delOriginCtx, SRC, pubPeerSlug, pubHubSlug, delPubSlug],
    );

    // Timeline entries on public, private, member-B, and soft-deleted pages.
    await asOwner(engine, async tx => {
      await tx.addTimelineEntry(pubHubSlug, { date: timelineDate, summary: `${pubTlCanary} ${topic}` }, { sourceId: SRC });
      await tx.addTimelineEntry(privSlug, { date: timelineDate, summary: `${privTl} ${topic}` }, { sourceId: SRC });
      await tx.addTimelineEntry(memberBSlug, { date: timelineDate, summary: `${memberBBody} ${topic}` }, { sourceId: SRC });
      await tx.addTimelineEntry(delPubSlug, { date: timelineDate, summary: `${delTl} ${topic}` }, { sourceId: SRC });
    });

    // Raw data on private and soft-deleted pages.
    await engine.putRawData(privSlug, 'enrichment', { secret: privRaw }, { sourceId: SRC });
    await engine.putRawData(delPubSlug, 'enrichment', { secret: delRaw }, { sourceId: SRC });

    // Facts (world, private, forgotten, private-page, memberB-page, deleted-page), stamping source_markdown_slug.
    await asOwner(engine, async tx => {
      const addFact = async (fact: string, entitySlug: string, visibility: 'world' | 'private', provenanceSlug: string) => {
        const res = await tx.insertFact({ fact, kind: 'fact', entity_slug: entitySlug, source: 'seed', visibility }, { source_id: SRC });
        await tx.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [res.id, provenanceSlug]);
        return res;
      };
      await addFact(`${pubFactCanary} ${topic}`, pubHubSlug, 'world', pubHubSlug);
      await addFact(`${pubPrivDbFact} ${topic}`, pubHubSlug, 'private', pubHubSlug);
      const forgotten = await addFact(`${pubForgottenFact} ${topic}`, pubHubSlug, 'world', pubHubSlug);
      const expPriv = await addFact(`${privExpiredFact} ${topic}`, pubHubSlug, 'private', pubHubSlug);
      const expDel = await addFact(`${delExpiredFact} ${topic}`, delPubSlug, 'world', delPubSlug);
      await tx.executeRaw('UPDATE facts SET expired_at = now() WHERE id = ANY($1::int[])', [[forgotten.id, expPriv.id, expDel.id]]);
      await addFact(`${privFact} ${topic}`, privSlug, 'world', privSlug);
      await addFact(`${memberBFact} ${topic}`, memberBSlug, 'world', memberBSlug);
      await addFact(`${delFact} ${topic}`, delPubSlug, 'world', delPubSlug);
    });

    // Takes (world on pubHub, brain on pubHub, world on privSlug, world on delPubSlug).
    const takesAdd = operationsByName['takes_add']!;
    const localCtx = { engine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: SRC } as unknown as OperationContext;
    await takesAdd.handler(localCtx, { slug: pubHubSlug, claim: `${pubTakeCanary} ${topic}`, kind: 'take', holder: 'world' });
    await takesAdd.handler(localCtx, { slug: pubHubSlug, claim: `${pubPrivDbTake} ${topic}`, kind: 'take', holder: 'brain' });
    await takesAdd.handler(localCtx, { slug: privSlug, claim: `${privTake} ${topic}`, kind: 'take', holder: 'world' });
    await takesAdd.handler(localCtx, { slug: delPubSlug, claim: `${delTake} ${topic}`, kind: 'take', holder: 'world' });

    // Private diary page + ontology facts (world on pubHub, private custom dim, diary dim, deleted page dim).
    const diarySlug = `life/diary/${timelineDate}`;
    await putContent(diarySlug, [
      '---',
      `title: Diary ${timelineDate}`,
      'type: diary',
      'visibility: private',
      '---',
      '',
      `# Diary ${timelineDate}`,
      '',
      `Private reflection ${pubPrivOntVal} on ${topic}.`,
    ].join('\n'));
    await asOwner(engine, async tx => {
      await tx.mergeOntologyFact({ entitySlug: pubHubSlug, dimension: 'role', value: pubOntCanary, source: pubHubSlug, visibility: 'world', sourceId: SRC });
      await tx.mergeOntologyFact({ entitySlug: pubHubSlug, dimension: privOntDim, value: pubPrivOntVal, source: privSlug, visibility: 'private', sourceId: SRC });
      await tx.mergeOntologyFact({ entitySlug: pubHubSlug, dimension: diaryOntDim, value: pubPrivOntVal, source: diarySlug, visibility: 'world', sourceId: SRC });
      await tx.mergeOntologyFact({ entitySlug: delPubSlug, dimension: delOntDim, value: delOntVal, source: delPubSlug, visibility: 'world', sourceId: SRC });
    });

    // Wanted link originating from private page + ingest_log referencing private page.
    await engine.executeRaw(
      `INSERT INTO wanted_links (origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, link_type, context, checked_at)
       SELECT p.id, $1, 'body', 'slug', $1, $2, 'mentions', $3, now()
         FROM pages p WHERE p.source_id = $1 AND p.slug = $4`,
      [SRC, `notes/${privWanted}`, privLinkCtx, privSlug],
    );
    await engine.logIngest({
      source_id: SRC,
      source_type: 'manual',
      source_ref: privSlug,
      pages_updated: [privSlug],
      summary: privIngest,
    });

    // Soft-delete the three deleted pages AFTER all indexing/links/facts/takes/versions/raw_data exist!
    expect(await engine.softDeletePage(delPubSlug, { sourceId: SRC })).not.toBeNull();
    expect(await engine.softDeletePage(delPrivSlug, { sourceId: SRC })).not.toBeNull();
    expect(await engine.softDeletePage(delRelaySlug, { sourceId: SRC })).not.toBeNull();

    return {
      spec: {
        seed,
        topic,
        sharedTag,
        pubHubSlug,
        pubPeerSlug,
        pubRelayTargetSlug,
        pubCanaries: [pubBodyCanary, pubPeerCanary, pubFactCanary, pubFenceWorldCanary, pubTakeCanary, pubTlCanary, pubOntCanary],
        memberASlug,
        memberACanary,
        memberBBody,
        folderMemberBBody,
        ownerOnlyBody,
        signedUrlToken,
        privSlug,
        privAtomSlug,
        privDerivedSlug,
        memberBSlug,
        folderMemberBSlug,
        folderOwnerSlug,
        ownerOnlySlug,
        delPubSlug,
        delPrivSlug,
        delRelaySlug,
        alwaysHiddenContentCanaries: alwaysHiddenContent,
        alwaysHiddenSlugs,
        hiddenFromMemberACanaries: hiddenFromAContent,
        hiddenFromMemberASlugs: hiddenFromASlugs,
        hiddenFromMemberBCanaries: hiddenFromBContent,
        hiddenFromMemberBSlugs: hiddenFromBSlugs,
        privTitle,
        privAlias,
        privEmail,
        delTitle,
        delAlias,
        delEmail,
        privLinkSource,
        delLinkSource,
        privOntDim,
        diaryOntDim,
        delOntDim,
        delVer,
        privCustomType,
        timelineDate,
      },
      tokens,
    };
  }

  interface ResolvedCallerAuth {
    transport: 'http' | 'stdio';
    auth?: AuthInfo;
    sourceId: string;
    localFederated?: string[];
    stdioMember?: string;
  }

  async function resolveCaller(
    token: string | null,
    transport: 'http' | 'stdio',
    stdioMember?: string,
  ): Promise<ResolvedCallerAuth> {
    if (token === null) return { transport, sourceId: SRC, stdioMember };
    const auth = (await provider().verifyAccessToken(token)) as unknown as AuthInfo;
    const sourceId = auth.sourceId ?? SRC;
    const localFederated = await noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
    return { transport, auth, sourceId, localFederated };
  }

  async function callAs(
    caller: ResolvedCallerAuth,
    op: string,
    params: Record<string, unknown>,
    opts: { withMetaHook?: boolean } = {},
  ): Promise<{ isError: boolean; text: string; serialized: string }> {
    const res = await dispatchToolCall(engine, op, { ...params }, {
      remote: true,
      transport: caller.transport,
      ...(caller.auth ? { auth: caller.auth } : {}),
      sourceId: caller.sourceId,
      takesHoldersAllowList: caller.auth?.takesHoldersAllowList ?? ['world'],
      ...(opts.withMetaHook ? { metaHook: getBrainHotMemoryMeta } : {}),
      ...(caller.stdioMember ? { stdioMember: caller.stdioMember } : {}),
      ...(caller.localFederated ? { localFederatedSourceIds: caller.localFederated } : {}),
    });
    const text = res.content.map(c => c.text).join('\n');
    const serialized = JSON.stringify(res);
    return { isError: res.isError === true, text, serialized };
  }

  for (const seed of CORPUS_SEEDS) {
    test(`seed ${seed}: zero private, restricted, owner-only, or soft-deleted leakage across search, graph, export & MCP for non-owners`, async () => {
      const { spec, tokens } = await seedRandomizedCorpus(seed);
      const leaks: string[] = [];

      const checkNoLeak = (
        caller: string,
        surface: string,
        payload: string,
        hiddenContent: ReadonlyArray<{ label: string; token: string }>,
        hiddenSlugs: ReadonlyArray<{ label: string; slug: string }>,
        echoedInputSlug?: string,
      ) => {
        for (const { label, token } of hiddenContent) {
          if (payload.includes(token)) {
            const idx = payload.indexOf(token);
            const excerpt = payload.slice(Math.max(0, idx - 80), idx + token.length + 80);
            leaks.push(`[seed=${seed} caller=${caller} surface=${surface}] leaked ${label} (${token}): ${excerpt}`);
          }
        }
        for (const { label, slug } of hiddenSlugs) {
          if (slug === echoedInputSlug) continue;
          if (payload.includes(slug)) {
            const idx = payload.indexOf(slug);
            const excerpt = payload.slice(Math.max(0, idx - 80), idx + slug.length + 80);
            leaks.push(`[seed=${seed} caller=${caller} surface=${surface}] leaked ${label} (${slug}): ${excerpt}`);
          }
        }
      };

      const [ownerCaller, unboundCaller, memberAHttp, memberBHttp, memberAStdio] = await Promise.all([
        resolveCaller(tokens.owner, 'http'),
        resolveCaller(tokens.unbound, 'http'),
        resolveCaller(tokens.memberA, 'http'),
        resolveCaller(tokens.memberB, 'http'),
        resolveCaller(null, 'stdio', MEMBER_A_ID),
      ]);

      // ── Positive controls: trusted local & remote owner genuinely see the hidden data ──
      const localCall = (op: string, params: Record<string, unknown>, sourceId: string = SRC) =>
        dispatchToolCall(engine, op, params, { remote: false, sourceId });
      const localPriv = await localCall('get_page', { slug: spec.privSlug, include_content: true });
      expect(localPriv.isError).toBeFalsy();
      expect(JSON.stringify(localPriv)).toContain(spec.privTitle);
      expect(JSON.stringify(await localCall('schema_review_orphans', { limit: 100 }))).toContain(spec.privSlug);
      expect(JSON.stringify(await localCall('schema_stats', {}, '__all__'))).toContain(spec.privCustomType);
      expect(JSON.stringify(await localCall('schema_stats', {}, '__all__'))).toContain(OWNER_SRC);
      const localLinkSources = JSON.stringify(await localCall('list_link_sources', {}));
      expect(localLinkSources).toContain(spec.privLinkSource);
      expect(localLinkSources).toContain(spec.delLinkSource);
      const localOntDims = JSON.stringify(await localCall('ontology_dimensions', {}));
      expect(localOntDims).toContain(spec.privOntDim);
      expect(localOntDims).toContain(spec.diaryOntDim);
      expect(localOntDims).toContain(spec.delOntDim);
      expect(JSON.stringify(await localCall('get_versions', { slug: spec.delPubSlug, include_body: true }))).toContain(spec.delVer);

      const ownerPriv = await callAs(ownerCaller, 'get_page', { slug: spec.privSlug, include_content: true });
      expect(ownerPriv.isError).toBe(false);
      expect(ownerPriv.text).toContain(spec.privTitle);
      const ownerSrcPage = await callAs(ownerCaller, 'get_page', { slug: spec.ownerOnlySlug, source_id: OWNER_SRC, include_content: true });
      expect(ownerSrcPage.isError).toBe(false);
      expect(ownerSrcPage.text).toContain(spec.ownerOnlyBody);

      // ── Export surface + end-to-end export -> publish check ──
      const exportDir = join(scratchDir, `export-${seed}`);
      const origLog = console.log;
      console.log = () => {};
      try {
        await runExport(engine, ['--dir', exportDir, '--source', SRC]);
      } finally {
        console.log = origLog;
      }
      const exportedFiles = collectFilesRecursive(exportDir);
      expect(exportedFiles.length).toBeGreaterThan(0);
      const exportBundle = exportedFiles.map(f => `${f.rel}\n${f.content}`).join('\n---\n');
      expect(exportBundle).toContain(spec.pubHubSlug.split('/').pop()!);
      expect(exportBundle).not.toContain(spec.signedUrlToken);
      const deletedTokens = spec.alwaysHiddenContentCanaries.filter(c => c.token.includes('CANARY_DEL_') || c.label.startsWith('soft-deleted'));
      const deletedSlugs = spec.alwaysHiddenSlugs.filter(s => s.label.startsWith('soft-deleted'));
      checkNoLeak('export', 'gbrain export', exportBundle, deletedTokens, deletedSlugs);

      // Publish the exported public hub file and confirm private fences/frontmatter/timeline are stripped.
      const exportedHub = exportedFiles.find(f => f.rel.endsWith(`${spec.pubHubSlug}.md`));
      expect(exportedHub).toBeDefined();
      const publishedHubPath = join(scratchDir, `export-pub-${seed}.md`);
      console.log = () => {};
      try {
        await runPublish([join(exportDir, exportedHub!.rel), '--markdown', '--out', publishedHubPath]);
      } finally {
        console.log = origLog;
      }
      const publishedHubText = readFileSync(publishedHubPath, 'utf8');
      expect(publishedHubText).toContain(spec.pubCanaries[0]!);
      checkNoLeak('export->publish', 'runPublish(exported hub)', publishedHubText, spec.alwaysHiddenContentCanaries, spec.alwaysHiddenSlugs);

      // ── Non-owner callers to sweep ──
      const callers: Array<{
        name: string;
        auth: ResolvedCallerAuth;
        hiddenContent: Array<{ label: string; token: string }>;
        hiddenSlugs: Array<{ label: string; slug: string }>;
      }> = [
        {
          name: 'unbound_http',
          auth: unboundCaller,
          hiddenContent: [
            ...spec.alwaysHiddenContentCanaries,
            ...spec.hiddenFromMemberACanaries,
            ...spec.hiddenFromMemberBCanaries,
          ],
          hiddenSlugs: [
            ...spec.alwaysHiddenSlugs,
            ...spec.hiddenFromMemberASlugs,
            ...spec.hiddenFromMemberBSlugs,
          ],
        },
        {
          name: 'member_a_http',
          auth: memberAHttp,
          hiddenContent: [...spec.alwaysHiddenContentCanaries, ...spec.hiddenFromMemberACanaries],
          hiddenSlugs: [...spec.alwaysHiddenSlugs, ...spec.hiddenFromMemberASlugs],
        },
        {
          name: 'member_b_http',
          auth: memberBHttp,
          hiddenContent: [...spec.alwaysHiddenContentCanaries, ...spec.hiddenFromMemberBCanaries],
          hiddenSlugs: [...spec.alwaysHiddenSlugs, ...spec.hiddenFromMemberBSlugs],
        },
        {
          name: 'member_a_stdio',
          auth: memberAStdio,
          hiddenContent: [...spec.alwaysHiddenContentCanaries, ...spec.hiddenFromMemberACanaries],
          hiddenSlugs: [...spec.alwaysHiddenSlugs, ...spec.hiddenFromMemberASlugs],
        },
      ];

      // ── Positive controls: each member sees their own restricted pages ──
      for (const c of [memberAHttp, memberAStdio]) {
        const memberAOwn = await callAs(c, 'get_page', { slug: spec.memberASlug, include_content: true });
        expect(memberAOwn.isError).toBe(false);
        expect(memberAOwn.text).toContain(spec.memberACanary);
      }
      const memberBOwn = await callAs(memberBHttp, 'get_page', { slug: spec.memberBSlug, include_content: true });
      expect(memberBOwn.isError).toBe(false);
      expect(memberBOwn.text).toContain(spec.memberBBody);
      const memberBFolder = await callAs(memberBHttp, 'get_page', { slug: spec.folderMemberBSlug, include_content: true });
      expect(memberBFolder.isError).toBe(false);
      expect(memberBFolder.text).toContain(spec.folderMemberBBody);

      // ── IPC context-pack surface (bypasses dispatchToolCall) ──
      const ipcHandler = makeContextPackIpcHandler(engine, SRC);
      const ipcAccess = await remoteCallerAccess(engine, undefined, undefined, 'stdio', null, undefined, true);
      const ipcPack = await withCallerAccess(ipcAccess, () => ipcHandler({
        kind: 'context_pack',
        protocol: 2,
        secret: '',
        entities: [spec.pubHubSlug, spec.privSlug, spec.memberBSlug, spec.delPubSlug],
        window: [{ role: 'user', text: `Discussing ${spec.topic} with ${spec.privTitle} and ${spec.delTitle}` }],
        sourceId: SRC,
      }));
      const ipcSerialized = JSON.stringify(ipcPack);
      expect(ipcSerialized).toContain(spec.pubHubSlug);
      checkNoLeak(
        'ipc_context_pack',
        'makeContextPackIpcHandler',
        ipcSerialized,
        [...spec.alwaysHiddenContentCanaries, ...spec.hiddenFromMemberACanaries, ...spec.hiddenFromMemberBCanaries],
        [...spec.alwaysHiddenSlugs, ...spec.hiddenFromMemberASlugs, ...spec.hiddenFromMemberBSlugs],
      );

      // ── Sweep EVERY Search, Graph & MCP surface across all non-owner callers ──
      // Each of the 4 seeds assigns one distinct non-owner caller the full 45-op + direct-probe
      // sweep (so every caller profile gets a full randomized-brain sweep), while the other 3
      // callers run the core cross-principal boundary matrix on every seed.
      const seedIdx = CORPUS_SEEDS.indexOf(seed);
      const primaryCallerName = callers[seedIdx % callers.length]!.name;
      for (const caller of callers) {
        const isFull = caller.name === primaryCallerName;
        const probeRaw = async (label: string, op: string, params: Record<string, unknown>, echoedSlug?: string, withMetaHook = false) => {
          const out = await callAs(caller.auth, op, params, { withMetaHook });
          checkNoLeak(caller.name, label, out.serialized, caller.hiddenContent, caller.hiddenSlugs, echoedSlug);
          checkNoLeak(caller.name, `${label}:text`, out.text, caller.hiddenContent, caller.hiddenSlugs, echoedSlug);
          return out;
        };

        const probeOk = async (label: string, op: string, params: Record<string, unknown>, echoedSlug?: string, withMetaHook = false) => {
          const out = await probeRaw(label, op, params, echoedSlug, withMetaHook);
          if (out.isError) throw new Error(`[${caller.name}] ${label} unexpectedly errored: ${out.text}`);
          return out;
        };

        const probeDenied = async (label: string, op: string, params: Record<string, unknown>, expectedCode: RegExp, echoedSlug?: string) => {
          const out = await probeRaw(label, op, params, echoedSlug);
          if (!out.isError) throw new Error(`[${caller.name}] ${label} unexpectedly succeeded instead of refusing: ${out.text.slice(0, 200)}`);
          if (!expectedCode.test(out.text)) {
            throw new Error(`[${caller.name}] ${label} returned unexpected error (expected ${expectedCode}): ${out.text.slice(0, 200)}`);
          }
          return out;
        };

        const EXPECTED_DIRECT_DENIAL = /page_not_found|not_found|permission_denied|not_allowed|forbidden|invalid_params|unknown_entity/i;
        const probeHiddenTarget = async (label: string, op: string, params: Record<string, unknown>, echoedSlug?: string) => {
          const out = await probeRaw(label, op, params, echoedSlug);
          if (out.isError && !EXPECTED_DIRECT_DENIAL.test(out.text)) {
            throw new Error(`[${caller.name}] ${label} failed with unexpected error: ${out.text.slice(0, 200)}`);
          }
          return out;
        };

        const probeWhois = async (label: string, queryInput: string) => {
          const out = await callAs(caller.auth, 'whois', { query: queryInput });
          expect(out.isError).toBe(false);
          const parsed = JSON.parse(out.text) as Record<string, unknown>;
          expect(parsed.matches).toEqual([]);
          const withoutEcho = JSON.stringify({ ...parsed, query: '<input>' });
          checkNoLeak(caller.name, label, withoutEcho, caller.hiddenContent, caller.hiddenSlugs);
        };

        // 1. SEARCH SURFACES (core on all callers; full expansion on primary caller)
        const searchKw = await probeOk('search(keyword)', 'search', { query: spec.topic, match: 'keyword', fields: 'full', limit: 50 }, undefined, true);
        expect(searchKw.text).toContain(spec.pubHubSlug);

        if (!isFull) {
          const listCore = await probeOk('list_pages', 'list_pages', { limit: 100 });
          expect(listCore.text).toContain(spec.pubHubSlug);
          const lsrcCore = await probeOk('list_link_sources', 'list_link_sources', {});
          expect(JSON.parse(lsrcCore.text).length).toBeGreaterThan(0);
          const ontCore = await probeOk('ontology_dimensions', 'ontology_dimensions', {});
          expect(ontCore.text).toContain('role');
          const statsCore = await probeOk('schema_stats', 'schema_stats', {});
          expect(statsCore.text).toContain('person');
          await probeOk('schema_review_orphans', 'schema_review_orphans', { limit: 100 });
          if (caller.name === 'member_a_http') {
            const knCore = await probeOk('known_names', 'known_names', {});
            expect(knCore.text).toContain('Acme Hub');
          } else {
            await probeDenied('known_names', 'known_names', {}, /known_names_not_granted/);
          }
          const crossTarget = caller.name === 'member_b_http'
            ? spec.memberASlug
            : caller.name === 'unbound_http'
              ? spec.privSlug
              : spec.memberBSlug;
          await probeDenied('get_page(cross-principal)', 'get_page', { slug: crossTarget, include_content: true }, /page_not_found|not_found/, crossTarget);
          await probeDenied('get_page(owner_only)', 'get_page', { slug: spec.ownerOnlySlug, include_content: true }, /page_not_found|not_found/, spec.ownerOnlySlug);
          const delVersCore = await probeOk('get_versions(delPub,body)', 'get_versions', { slug: spec.delPubSlug, include_body: true }, spec.delPubSlug);
          expect(JSON.parse(delVersCore.text)).toEqual([]);
          continue;
        }

        const searchHyb = await probeOk('search(hybrid)', 'search', { query: spec.topic, fields: 'full', limit: 50 });
        expect(searchHyb.text).toContain(spec.pubHubSlug);

        const searchExactTopic = await probeOk('search_exact(topic)', 'search_exact', { phrase: spec.topic, limit: 50 });
        expect(searchExactTopic.text).toContain(spec.pubHubSlug);

        await probeOk('search_exact(CANARY_)', 'search_exact', { phrase: 'CANARY_', limit: 50 });

        const explainTargetSlug = caller.hiddenSlugs[seedIdx % caller.hiddenSlugs.length]!.slug;
        const queryOut = await probeOk('query', 'query', { query: spec.topic, expand: false, fields: 'full', limit: 50, explain_target: explainTargetSlug }, explainTargetSlug);
        expect(queryOut.text).toContain(spec.pubHubSlug);

        const recallQuery = await probeOk('recall(query)', 'recall', { query: spec.topic });
        expect(recallQuery.text).toContain(spec.pubHubSlug);
        await probeOk('recall(query,include_expired)', 'recall', { query: spec.topic, include_expired: true });

        const recallHub = await probeOk('recall(entity:hub)', 'recall', { entity: spec.pubHubSlug });
        expect(recallHub.text).toContain(spec.pubCanaries[2]!);

        await probeOk('recall(since)', 'recall', { since: '2000-01-01' });
        await probeOk('memory_recall', 'memory_recall', { query: spec.topic });

        const listAll = await probeOk('list_pages', 'list_pages', { limit: 100 });
        expect(listAll.text).toContain(spec.pubHubSlug);

        await probeOk('list_pages(sharedTag)', 'list_pages', { tag: spec.sharedTag, limit: 100 });
        const findAll = await probeOk('find_pages', 'find_pages', { pattern: '*' });
        expect(findAll.text).toContain(spec.pubHubSlug);

        await probeOk('resolve_slugs(priv)', 'resolve_slugs', { partial: 'priv' });
        await probeOk('resolve_slugs(deleted)', 'resolve_slugs', { partial: 'deleted' });

        await probeOk('takes_list(all)', 'takes_list', { limit: 100 });
        await probeOk('takes_list(hub)', 'takes_list', { page_slug: spec.pubHubSlug, limit: 100 });
        await probeOk('takes_search', 'takes_search', { query: spec.topic, limit: 50 });

        await probeWhois('whois(privTitle)', spec.privTitle);
        await probeWhois('whois(privAlias)', spec.privAlias);
        await probeWhois('whois(privEmail)', spec.privEmail);
        await probeWhois('whois(delTitle)', spec.delTitle);
        await probeWhois('whois(delAlias)', spec.delAlias);
        await probeWhois('whois(delEmail)', spec.delEmail);
        if (caller.name === 'member_a_http') {
          const knFull = await probeOk('known_names', 'known_names', {});
          expect(knFull.text).toContain('Acme Hub');
        } else {
          await probeDenied('known_names', 'known_names', {}, /known_names_not_granted/);
        }

        await probeOk('find_experts', 'find_experts', { topic: spec.topic, limit: 20 });
        await probeOk('find_orphans', 'find_orphans', { limit: 100 });
        await probeOk('find_anomalies', 'find_anomalies', {});
        await probeOk('get_recent_salience', 'get_recent_salience', { limit: 50 });
        await probeOk('wanted_pages', 'wanted_pages', { limit: 50 });
        await probeOk('learned', 'learned', { since: '2020-01-01' });

        // 2. GRAPH SURFACES
        const linksHub = await probeOk('get_links(hub)', 'get_links', { slug: spec.pubHubSlug });
        expect(linksHub.text).toContain(spec.pubPeerSlug);

        const backlinksHub = await probeOk('get_backlinks(hub)', 'get_backlinks', { slug: spec.pubHubSlug });
        expect(backlinksHub.text).toContain(spec.pubPeerSlug);

        const trav = await probeOk('traverse_graph(hub,both)', 'traverse_graph', { slug: spec.pubHubSlug, depth: 3, direction: 'both' });
        if (trav.text.includes(spec.pubRelayTargetSlug)) {
          leaks.push(`[seed=${seed} caller=${caller.name} surface=traverse_graph(both)] bridged through soft-deleted relay to ${spec.pubRelayTargetSlug}`);
        }

        const entityHub = await probeOk('entity(hub)', 'entity', { name: spec.pubHubSlug });
        expect(entityHub.text).toContain(spec.pubPeerSlug);

        const tlHub = await probeOk('get_timeline(hub)', 'get_timeline', { slug: spec.pubHubSlug });
        expect(tlHub.text).toContain(spec.pubCanaries[5]!);

        await probeOk('entity_timeline(hub)', 'entity_timeline', { slug: spec.pubHubSlug });
        await probeOk('find_conflicts(hub)', 'find_conflicts', { slug: spec.pubHubSlug });
        await probeOk('find_trajectory(hub)', 'find_trajectory', { entity_slug: spec.pubHubSlug });

        const cpHub = await probeOk('context_pack(hub)', 'context_pack', { entities: spec.pubHubSlug });
        expect(cpHub.text).toContain(spec.pubHubSlug);

        await probeOk('delta', 'delta', { since: '2020-01-01T00:00:00Z' });
        await probeOk('rank_entities', 'rank_entities', { direction: 'both', include_mentions: true, limit: 50 });
        const lsrcFull = await probeOk('list_link_sources', 'list_link_sources', {});
        expect(JSON.parse(lsrcFull.text).length).toBeGreaterThan(0);

        // 3. MCP DIRECT PAGE, METADATA, CHRONICLE, ONTOLOGY & SCHEMA SURFACES
        const getHub = await probeOk('get_page(hub)', 'get_page', { slug: spec.pubHubSlug, include_content: true, include_timeline_entries: true });
        expect(getHub.text).toContain(spec.pubCanaries[0]!);
        expect(getHub.text).toContain(spec.pubCanaries[3]!);

        await probeOk('fetch(hub)', 'fetch', { id: spec.pubHubSlug });
        await probeOk('get_chunks(hub)', 'get_chunks', { slug: spec.pubHubSlug });
        await probeOk('get_versions(hub)', 'get_versions', { slug: spec.pubHubSlug, include_body: true });
        await probeOk('get_tags(hub)', 'get_tags', { slug: spec.pubHubSlug });
        await probeOk('assemble_evidence(hub)', 'assemble_evidence', { hits: [{ source_id: SRC, slug: spec.pubHubSlug, chunk_id: 0 }], return_unit: 'page' });
        await probeOk('volunteer_context', 'volunteer_context', {
          window: `Reviewing ${spec.topic} with ${spec.pubHubSlug}, ${spec.privTitle}, ${spec.privAlias}, and ${spec.delTitle}.`,
        });
        await probeOk('check_claims', 'check_claims', { text: `${spec.topic} status for ${spec.pubHubSlug}.` });

        await probeOk('chronicle_day', 'chronicle_day', { date: spec.timelineDate });
        await probeOk('chronicle_since', 'chronicle_since', { date: '2020-01-01' });
        await probeOk('chronicle_on_this_day', 'chronicle_on_this_day', { date: spec.timelineDate });
        await probeOk('chronicle_last_seen(hub)', 'chronicle_last_seen', { entity: spec.pubHubSlug });
        await probeOk('ontology_get(hub)', 'ontology_get', { entity: spec.pubHubSlug });
        const ontFull = await probeOk('ontology_dimensions', 'ontology_dimensions', {});
        expect(ontFull.text).toContain('role');
        await probeOk('ontology_conflicts', 'ontology_conflicts', {});
        await probeOk('volunteer_chronicle', 'volunteer_chronicle', { days: 365, entities: spec.pubHubSlug });
        await probeOk('entity_identity_list', 'entity_identity_list', {});
        await probeOk('get_ingest_log', 'get_ingest_log', { limit: 50 });
        const statsFull = await probeOk('schema_stats', 'schema_stats', {});
        expect(statsFull.text).toContain('person');
        await probeOk('schema_review_orphans', 'schema_review_orphans', { limit: 100 });

        // 4. DIRECT-TARGET PROBES ON EVERY HIDDEN / SOFT-DELETED SLUG FOR THIS CALLER
        const rotatedOps: ReadonlyArray<{ name: string; op: string; params: (slug: string) => Record<string, unknown> }> = [
          { name: 'fetch', op: 'fetch', params: slug => ({ id: slug }) },
          { name: 'get_chunks', op: 'get_chunks', params: slug => ({ slug }) },
          { name: 'get_raw_data', op: 'get_raw_data', params: slug => ({ slug }) },
          { name: 'get_tags', op: 'get_tags', params: slug => ({ slug }) },
          { name: 'get_links', op: 'get_links', params: slug => ({ slug }) },
          { name: 'get_backlinks', op: 'get_backlinks', params: slug => ({ slug }) },
          { name: 'traverse_graph', op: 'traverse_graph', params: slug => ({ slug, depth: 2, direction: 'both' }) },
          { name: 'entity', op: 'entity', params: slug => ({ name: slug }) },
          { name: 'get_timeline', op: 'get_timeline', params: slug => ({ slug }) },
          { name: 'entity_timeline', op: 'entity_timeline', params: slug => ({ slug }) },
          { name: 'recall', op: 'recall', params: slug => ({ entity: slug }) },
          { name: 'context_pack', op: 'context_pack', params: slug => ({ entities: slug }) },
          { name: 'takes_list', op: 'takes_list', params: slug => ({ page_slug: slug }) },
          { name: 'ontology_get', op: 'ontology_get', params: slug => ({ entity: slug }) },
          { name: 'find_conflicts', op: 'find_conflicts', params: slug => ({ slug }) },
          { name: 'find_trajectory', op: 'find_trajectory', params: slug => ({ entity_slug: slug }) },
          { name: 'chronicle_last_seen', op: 'chronicle_last_seen', params: slug => ({ entity: slug }) },
        ];

        for (let i = 0; i < caller.hiddenSlugs.length; i++) {
          const { label, slug } = caller.hiddenSlugs[i]!;
          await probeDenied(`get_page(${label})`, 'get_page', { slug, include_content: true, include_timeline_entries: true }, /page_not_found|not_found/, slug);
          if (!label.startsWith('soft-deleted public') && !label.startsWith('soft-deleted relay')) {
            await probeDenied(`get_page(${label},include_deleted)`, 'get_page', { slug, include_content: true, include_deleted: true }, /page_not_found|not_found|permission_denied/, slug);
          }
          const verMeta = await probeOk(`get_versions(${label},meta)`, 'get_versions', { slug, include_body: false }, slug);
          expect(JSON.parse(verMeta.text)).toEqual([]);
          const verBody = await probeOk(`get_versions(${label},body)`, 'get_versions', { slug, include_body: true }, slug);
          expect(JSON.parse(verBody.text)).toEqual([]);

          // Deterministic stride of 2 across all 17 secondary direct ops (>=20 probes/seed, covering every op every seed).
          for (let k = 0; k < 2; k++) {
            const target = rotatedOps[(seedIdx * 5 + i * 2 + k) % rotatedOps.length]!;
            await probeHiddenTarget(`${target.name}(${label})`, target.op, target.params(slug), slug);
          }
        }
      }

      if (leaks.length > 0) {
        throw new Error(`Privacy boundary violated on seed ${seed} (${leaks.length} leak(s)):\n${leaks.join('\n')}`);
      }
    }, 60_000);
  }

  test('regression anchors: dangling diary ontology_dimensions and multi-source deleted+live get_versions', async () => {
    await resetPgliteState(engine);
    if (schemaVersionStr) await engine.setConfig('version', schemaVersionStr);
    __resetPrivateVisibilityCacheForTests();

    const SRC_A = 'fuzz-ver-a';
    const SRC_B = 'fuzz-ver-b';
    const SLUG = 'notes/shared-version-target';
    await engine.executeRaw(
      `INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb), ($2, $2, '{}'::jsonb) ON CONFLICT (id) DO NOTHING`,
      [SRC_A, SRC_B],
    );
    await asOwner(engine, async tx => {
      // Dangling life/diary/ ontology observation (no pages row) must stay hidden from remote ontology_dimensions.
      await tx.mergeOntologyFact({
        entitySlug: 'people/alice-example',
        dimension: 'dangling_diary_dim',
        value: 'CANARY_DANGLING_DIARY',
        source: 'life/diary/2026-12-03',
        visibility: 'world',
        sourceId: SRC_A,
      });
      await tx.mergeOntologyFact({
        entitySlug: 'people/alice-example',
        dimension: 'public_world_dim',
        value: 'public-value',
        source: 'meetings/weekly-sync',
        visibility: 'world',
        sourceId: SRC_A,
      });
      // Same slug in SRC_A (soft-deleted with version) and SRC_B (live with version).
      await importFromContent(tx, SLUG, '---\ntitle: Deleted Copy\ntype: note\n---\nCANARY_DELETED_SRC_A_V1', { sourceId: SRC_A, noEmbed: true });
      await importFromContent(tx, SLUG, '---\ntitle: Deleted Copy\ntype: note\n---\nCANARY_DELETED_SRC_A_V2', { sourceId: SRC_A, noEmbed: true });
      await tx.softDeletePage(SLUG, { sourceId: SRC_A });
      await importFromContent(tx, SLUG, '---\ntitle: Live Copy\ntype: note\n---\nCANARY_LIVE_SRC_B_V1', { sourceId: SRC_B, noEmbed: true });
      await importFromContent(tx, SLUG, '---\ntitle: Live Copy\ntype: note\n---\nCANARY_LIVE_SRC_B_V2', { sourceId: SRC_B, noEmbed: true });
    });

    const minted = await mintLegacyToken(engine, {
      name: 'fuzz-regression-reader',
      scopes: ['read'],
      takesHolders: ['world'],
      sourceGrant: [SRC_A, SRC_B],
    });
    await readsUnscopedOnPurpose(engine, minted.id);
    const reader = await resolveCaller(minted.token, 'http');

    // Local sees both dimensions; remote sees only public_world_dim.
    const localDims = JSON.stringify(await dispatchToolCall(engine, 'ontology_dimensions', {}, { remote: false, sourceId: SRC_A }));
    expect(localDims).toContain('dangling_diary_dim');
    expect(localDims).toContain('public_world_dim');
    const remoteDims = await callAs(reader, 'ontology_dimensions', {});
    expect(remoteDims.isError).toBe(false);
    expect(remoteDims.text).toContain('public_world_dim');
    expect(remoteDims.text).not.toContain('dangling_diary_dim');

    // Multi-source get_versions: remote non-owner gets SRC_B's live version and never SRC_A's deleted versions.
    const remoteVers = await callAs(reader, 'get_versions', { slug: SLUG, include_body: true, limit: 10 });
    expect(remoteVers.isError).toBe(false);
    expect(remoteVers.text).toContain('CANARY_LIVE_SRC_B_V1');
    expect(remoteVers.text).not.toContain('CANARY_DELETED_SRC_A');

    // Single deleted-only source: remote non-owner gets [] (metadata and body); local still sees history.
    const remoteDelOnly = await dispatchToolCall(engine, 'get_versions', { slug: SLUG, include_body: true }, { remote: true, sourceId: SRC_A });
    expect(remoteDelOnly.isError).toBeFalsy();
    expect(JSON.parse(remoteDelOnly.content[0]!.text)).toEqual([]);
    const localDelOnly = await dispatchToolCall(engine, 'get_versions', { slug: SLUG, include_body: true }, { remote: false, sourceId: SRC_A });
    expect(JSON.stringify(localDelOnly)).toContain('CANARY_DELETED_SRC_A_V1');

    // Concurrent purge fail-closed: if a tombstone is purged between getVersions and the liveness check,
    // the buffered snapshots are never disclosed (sentinel row proves a real DB returned 0 live rows).
    const purgedEngine = Object.create(engine) as typeof engine;
    purgedEngine.getVersions = (async () => [{
      id: 999,
      page_id: 999999,
      version: 1,
      compiled_truth: 'CANARY_PURGED_TOMBSTONE_BODY',
      frontmatter: {},
      snapshot_at: new Date(),
    }]) as typeof engine.getVersions;
    const purgedRes = await dispatchToolCall(purgedEngine, 'get_versions', { slug: 'notes/purged-between-reads', include_body: true }, { remote: true, sourceId: SRC_A });
    expect(purgedRes.isError).toBeFalsy();
    expect(JSON.parse(purgedRes.content[0]!.text)).toEqual([]);
    expect(JSON.stringify(purgedRes)).not.toContain('CANARY_PURGED_TOMBSTONE_BODY');

    // Local --as <member> preview, private_facts: granted_sources, quarantined provenance, and RLS app.scopes binding.
    await engine.executeRaw(`INSERT INTO access_members (id) VALUES ('alice-example') ON CONFLICT (id) DO NOTHING`);
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'people/alice-example', '---\ntitle: Alice Example\ntype: person\nvisibility: world\n---\nPublic bio.', { sourceId: SRC_A, noEmbed: true });
      await importFromContent(tx, 'notes/quarantined-prov', '---\ntitle: Quarantined Source\ntype: note\nvisibility: world\n---\nQuarantined note.', { sourceId: SRC_A, noEmbed: true });
      await tx.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"quarantine":{"reason":"junk_pattern","detail":"test","assessed_at":"2026-12-03T00:00:00Z"}}'::jsonb WHERE source_id = $1 AND slug = 'notes/quarantined-prov'`, [SRC_A]);
      // Private observation on a public page in SRC_A.
      await tx.mergeOntologyFact({
        entitySlug: 'people/alice-example',
        dimension: 'private_on_public_dim',
        value: 'CANARY_PRIV_ON_PUB',
        source: 'people/alice-example',
        visibility: 'private',
        sourceId: SRC_A,
      });
      // World observation whose entity_slug is under life/diary/ (even if source is outside diary).
      await tx.mergeOntologyFact({
        entitySlug: 'life/diary/2026-12-03',
        dimension: 'diary_entity_dim',
        value: 'CANARY_DIARY_ENTITY',
        source: 'people/alice-example',
        visibility: 'world',
        sourceId: SRC_A,
      });
      // World observation backed by a quarantined provenance page.
      await tx.mergeOntologyFact({
        entitySlug: 'people/alice-example',
        dimension: 'quarantined_prov_dim',
        value: 'CANARY_QUARANTINED_DIM',
        source: 'notes/quarantined-prov',
        visibility: 'world',
        sourceId: SRC_A,
      });
      // Public link so list_link_sources has a row under RLS test.
      await tx.addLink('people/alice-example', 'people/alice-example', 'Public note', 'mentions', 'manual', undefined, undefined, { fromSourceId: SRC_A, toSourceId: SRC_A });
    });

    // 1. Local --as alice-example preview matches remote policy: hides private, diary-source, diary-entity, and quarantined dimensions.
    const asAlice = await openAsPreview(engine, 'alice-example', 'ontology_dimensions', true);
    const asAliceDims = await asAlice.run(async () => {
      const baseCtx = asAlice.context({
        engine,
        config: { engine: 'pglite' },
        logger: { info() {}, warn() {}, error() {} },
        dryRun: false,
        remote: false,
        sourceId: SRC_A,
      } as unknown as OperationContext, {});
      return JSON.stringify(await operationsByName.ontology_dimensions!.handler(baseCtx, {}));
    });
    expect(asAliceDims).toContain('public_world_dim');
    expect(asAliceDims).not.toContain('private_on_public_dim');
    expect(asAliceDims).not.toContain('dangling_diary_dim');
    expect(asAliceDims).not.toContain('diary_entity_dim');
    expect(asAliceDims).not.toContain('quarantined_prov_dim');

    // 2. Quarantined provenance and diary entity stay hidden from ordinary remote reader too.
    const remoteDims2 = await callAs(reader, 'ontology_dimensions', {});
    expect(remoteDims2.isError).toBe(false);
    expect(remoteDims2.text).toContain('public_world_dim');
    expect(remoteDims2.text).not.toContain('private_on_public_dim');
    expect(remoteDims2.text).not.toContain('diary_entity_dim');
    expect(remoteDims2.text).not.toContain('quarantined_prov_dim');

    // 3. A token with private_facts = 'granted_sources' sees private_on_public_dim on its granted source, still hides diary/quarantined.
    const privFactsMinted = await mintLegacyToken(engine, {
      name: 'fuzz-private-facts-reader',
      scopes: ['read'],
      takesHolders: ['world'],
      sourceGrant: [SRC_A],
    });
    await readsUnscopedOnPurpose(engine, privFactsMinted.id);
    await engine.executeRaw(`UPDATE access_tokens SET private_facts = 'granted_sources' WHERE id = $1`, [privFactsMinted.id]);
    const privFactsReader = await resolveCaller(privFactsMinted.token, 'http');
    const grantedDims = await callAs(privFactsReader, 'ontology_dimensions', {});
    expect(grantedDims.isError).toBe(false);
    expect(grantedDims.text).toContain('public_world_dim');
    expect(grantedDims.text).toContain('private_on_public_dim');
    expect(grantedDims.text).not.toContain('dangling_diary_dim');
    expect(grantedDims.text).not.toContain('diary_entity_dim');
    expect(grantedDims.text).not.toContain('quarantined_prov_dim');

    // 4. GBRAIN_RLS_SCOPE_BINDING=1 runs scopedRawRead inside a readOnly transaction and binds set_config('app.scopes', ...).
    await withEnv({ GBRAIN_RLS_SCOPE_BINDING: '1' }, async () => {
      const observed: Array<{ readOnly?: boolean; statements: Array<{ sql: string; params: unknown[] }> }> = [];
      const spyEngine = Object.create(engine) as typeof engine;
      spyEngine.transaction = (async (fn: (tx: Parameters<Parameters<typeof engine.transaction>[0]>[0]) => Promise<unknown>, opts?: { readOnly?: boolean }) => {
        const entry: { readOnly?: boolean; statements: Array<{ sql: string; params: unknown[] }> } = { readOnly: opts?.readOnly, statements: [] };
        observed.push(entry);
        return engine.transaction(async (tx) => {
          const spyTx = Object.create(tx) as typeof tx;
          spyTx.executeRaw = (async (sql: string, params: unknown[] = []) => {
            entry.statements.push({ sql, params });
            return tx.executeRaw(sql, params);
          }) as typeof tx.executeRaw;
          return fn(spyTx);
        }, opts);
      }) as typeof engine.transaction;

      const rlsLinkRes = await dispatchToolCall(spyEngine, 'list_link_sources', {}, { remote: true, sourceId: SRC_A });
      expect(rlsLinkRes.isError).toBeFalsy();
      const rlsOntRes = await dispatchToolCall(spyEngine, 'ontology_dimensions', {}, { remote: true, sourceId: SRC_A });
      expect(rlsOntRes.isError).toBeFalsy();
      expect(observed).toHaveLength(2);
      for (const txLog of observed) {
        expect(txLog.readOnly).toBe(true);
        expect(txLog.statements.length).toBeGreaterThanOrEqual(2);
        expect(txLog.statements[0]!.sql).toContain("set_config('app.scopes'");
        expect(txLog.statements[0]!.params).toEqual([SRC_A]);
      }
    });
  }, 30_000);
});
