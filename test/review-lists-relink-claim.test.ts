/**
 * extraction_pending's unattributed list proposes a non-destructive relink for each fact: `remember <the claim> --entity
 * <slug> --replaces <id>`. Two things that proposal must keep for every caller (the member's remote key, the operator's
 * `--as <member>` preview and the trusted local CLI):
 *  - it proposes a replacement only for the SAME claim. A fact whose hidden citation bullet was cut for the reader reads
 *    shorter than the stored claim, so the replacement would save a different, shortened claim over it: that row offers
 *    no relink (the caller reads the fact; the owner relinks it);
 *  - the suggested CLI command names the fact's visibility explicitly (`--visibility <v>`), as the MCP arguments do, and
 *    the local CLI command carries the stored text, not the quoted presentation.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { BrainEngine, NewFact } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { FIXTURE_OWNER } from './engine-parity/bound-key.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { SF, savedFactSeed } from './helpers/saved-fact-citations.ts';
import { asCliCall } from './helpers/as-cli.ts';

const MEMBER = SF.MEMBER;
const PRIVATE_FACT = 'The orchard ledger lives in the cellar vault.';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
const engines: Array<{ backend: string; engine: BrainEngine; close: () => Promise<void>; bob?: Caller }> = [];

beforeAll(async () => {
  for (const backend of testBackends()) {
    if (backend === 'pglite') {
      const engine = new PGLiteEngine();
      await engine.connect({ database_url: '' });
      await engine.initSchema();
      engines.push({ backend, engine, close: () => engine.disconnect() });
    } else {
      engines.push({ backend, ...(await isolatedPersistencePostgres(process.env.DATABASE_URL!)) });
    }
  }
  for (const e of engines) await seed(e);
}, 120_000);

afterAll(async () => {
  resetGateway();
  for (const e of engines) await e.close();
});

async function seed(e: (typeof engines)[number]): Promise<void> {
  const { engine } = e;
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, SF.READER);
  await addMember(engine, MEMBER);
  __resetPrivateVisibilityCacheForTests();
  await savedFactSeed(engine);
  const fact = { fact: PRIVATE_FACT, entity_slug: null, visibility: 'private', source: 'fixture', embedding: null } as NewFact;
  await engine.insertFact(fact, { source_id: 'default' });
  const minted = await mintLegacyToken(engine, { name: 'relink-claim-bob', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  e.bob = { token: '', clientId: 'relink-claim-bob', clientName: 'relink-claim-bob', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60,
    allowedOperations: ['extraction_pending'] } as Caller;
}

interface Row { fact_id: string; fact: string; visibility: string; quoted?: string; actions: Array<{ kind: string; argv: string[]; mcp?: { arguments: Record<string, unknown> } }> }
const PARAMS = { include: ['unattributed'] };

function unattributed(out: unknown): Row[] {
  const o = out as { error?: unknown; message?: unknown; content?: Array<{ text?: string }>; structuredContent?: { unattributed?: { rows: Row[] } }; result?: unknown; unattributed?: { rows: Row[] } };
  if (o.error !== undefined && o.content === undefined) throw new Error(`call refused: ${String(o.error)} ${String(o.message)}`);
  const body = o.content ? (o.structuredContent ?? JSON.parse(o.content[0]!.text!)) : (o.result ?? o);
  return (body as { unattributed: { rows: Row[] } }).unattributed.rows;
}

const callers = (e: (typeof engines)[number]) => ({
  remote: async () => unattributed(await dispatchToolCall(e.engine, 'extraction_pending', { ...PARAMS }, { remote: true, transport: 'http', sourceId: 'default', takesHoldersAllowList: ['world'], auth: e.bob! })),
  as: async () => unattributed(await asCliCall(e.engine, MEMBER, 'extraction_pending', { ...PARAMS })),
  local: async () => unattributed(await dispatchToolCall(e.engine, 'extraction_pending', { ...PARAMS }, { remote: false, sourceId: 'default' })),
});
const byText = (rows: Row[], needle: string) => rows.find(r => r.fact.includes(needle));
const relink = (r: Row | undefined) => r?.actions.filter(a => a.kind === 'relink') ?? [];

for (const backend of testBackends()) {
  const entry = () => engines.find(x => x.backend === backend)!;

  describe(`extraction_pending relink proposals (${backend})`, () => {
    for (const who of ['remote', 'as'] as const) {
      test(`${who}: a fact whose hidden citation bullet was cut gets no relink that would replace the stored claim with the shortened text`, async () => {
        const rows = await callers(entry())[who]();
        const shortened = byText(rows, 'Glimmerton Example keeps a public ledger');
        expect(shortened).toBeDefined();
        expect(shortened!.fact).not.toContain('sf H003');
        expect(relink(shortened)).toEqual([]);
        // The other direction: a fact nothing was cut from keeps its relink, with the claim the reader reads.
        const whole = byText(rows, 'marigoldvane demo');
        expect(relink(whole)).toHaveLength(1);
        expect(relink(whole)[0]!.argv[2]).toBe(whole!.fact);
      });
    }

    test('local: the same fact keeps its whole text and its relink, carrying the stored claim', async () => {
      const rows = await callers(entry()).local();
      const full = byText(rows, 'Glimmerton Example keeps a public ledger');
      expect(full!.fact).toContain('sf H003');
      expect(relink(full)).toHaveLength(1);
      expect(relink(full)[0]!.argv[2]).toBe(SF.FOLLOW_FACT);
    });

    for (const who of ['remote', 'as', 'local'] as const) {
      test(`${who}: the suggested CLI relink names the fact's visibility, as the MCP arguments do`, async () => {
        const rows = await callers(entry())[who]();
        for (const row of rows) for (const action of relink(row)) {
          const at = action.argv.indexOf('--visibility');
          expect(at).toBeGreaterThan(-1);
          expect(action.argv[at + 1]).toBe(row.visibility);
          expect(action.mcp!.arguments.visibility).toBe(row.visibility);
        }
        const world = rows.filter(r => relink(r).length > 0);
        expect(world.length).toBeGreaterThan(0);
      });
    }

    test('local: a private fact is relinked with --visibility private and the stored text; remote and --as never see it', async () => {
      const local = byText(await callers(entry()).local(), 'cellar vault');
      expect(local!.visibility).toBe('private');
      const argv = relink(local)[0]!.argv;
      expect(argv.slice(argv.indexOf('--visibility'))).toEqual(['--visibility', 'private']);
      expect(argv[2]).toBe(PRIVATE_FACT);
      expect(byText(await callers(entry()).remote(), 'cellar vault')).toBeUndefined();
      expect(byText(await callers(entry()).as(), 'cellar vault')).toBeUndefined();
    });
  });
}
