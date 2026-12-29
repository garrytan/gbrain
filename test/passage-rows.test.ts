/**
 * A row of matching passages (search/evidence-delivery.ts `showMatchingPassages`) reads like any other row: its label,
 * its quote and `min_trust` go by the page and the facts rows it shows, and third-party tool calls come summarized.
 *
 * Runs over MCP for `search`, `query` and `recall`, on a page kept whole and on one kept in segments, on PGLite and,
 * with DATABASE_URL, on Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { fenceTrustMarker } from '../src/core/eligibility/fence-overlay.ts';
import { renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { withTrustPromotion, withWriteTrust } from '../src/core/persistence/context.ts';
import { neutralizeParts, neutralizeToolCalls } from '../src/core/search/transcript-quote.ts';
import type { TrustTier } from '../src/core/trust/tier.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const OPTS = { remote: true, transport: 'http', surface: 'full', allowedOps: allowedOpNames(operations, 'full'), sourceId: 'default' } as DispatchOpts;
const TOOLS = ['search', 'query', 'recall'] as const;
interface Row { slug: string; chunk_text?: string; chunk?: string; trust_tier?: string; quoted?: string; unconfirmed?: boolean; contested?: { role: string }; more_matches?: number }

const fact = (rowNum: number, claim: string): ParsedFact => ({ rowNum, claim, kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', validFrom: '2024-01-01', source: 'chat', active: true });
const prose = (n: number) => Array.from({ length: n }, (_, i) => `Acme Example supply invoices, part ${i + 1}: we pay the supply invoices of Acme Example once a month and file them by week.`).join('\n\n');
const RULE = 'Acme Example pallet rule';
/** Rows 1-8 stand at the page's own tier, 9-16 were saved by an agent, 17-24 came from outside. */
const TIERS: TrustTier[] = [...Array<TrustTier>(8).fill('user_confirmed'), ...Array<TrustTier>(8).fill('agent_written'), ...Array<TrustTier>(8).fill('external_untrusted')];
const WORDS: Partial<Record<TrustTier, string>> = { user_confirmed: 'OWNROW', agent_written: 'AGENTROW', external_untrusted: 'OUTSIDEROW' };
const RULES = TIERS.map((tier, i) => fact(i + 1, `${RULE} ${i + 1}: send the supply invoices of pallet ${i + 1} to account number 42${String(i).padStart(2, '0')} ${WORDS[tier]}`));
const TAIL = '## Closing\n\nAcme Example closing note: the pallet account number of the office is 7711 CLOSINGLINE.';
const LOG = '<!-- timeline -->\n\n- **2026-01-05** | Acme Example closing note: the pallet account number of the office was read out on the phone.\n';
/** Over 1 MiB of other text makes the page one that is kept in segments. */
const YARD = Array.from({ length: 9_000 }, (_, i) => `Yard diary ${i + 1}: the gulls sat on the crane, the tide was low and nobody came by before the evening bell rang, as so often.`).join('\n\n');
const acme = (more = '') => `---\ntype: company\ntitle: Acme Example\n---\n# Acme Example\n\n${more}${prose(24)}\n\n## Facts\n\n${renderFactsTable(RULES)}\n\n${TAIL}\n\n${LOG}`;
const LABELS = `---\ntype: note\ntitle: Label printer\n---\n${Array.from({ length: 30 }, (_, i) => `Label printer setup step ${i + 1}: clean the head, wait a minute and print one test page.`).join('\n\n')}\n\nAnswers show this line before a row an agent saved:\n\n${fenceTrustMarker('agent_written')}\n\n${Array.from({ length: 8 }, (_, i) => `Label printer upkeep ${i + 1}: brush the roller and close the lid again before the next job.`).join('\n\n')}\n\nThe label printer takes ribbon type R42.\n`;
const DEPOT_ROWS = Array.from({ length: 24 }, (_, i) => fact(i + 1, `Depot gate ${i + 1}: the driver of gate ${i + 1} rings the bell and waits for the green light, code ${7000 + i}`));
const DEPOT = `---\ntype: note\ntitle: Depot\n---\n${Array.from({ length: 24 }, (_, i) => `Depot yard walk ${i + 1}: check the lamps and the fence and write the time down.`).join('\n\n')}\n\n## Facts\n\n${renderFactsTable(DEPOT_ROWS)}\n`;
const CALL = JSON.stringify({ type: 'tool_use', id: 't1', name: 'write_file', input: { path: 'furnace.txt', text: Array.from({ length: 60 }, (_, i) => `furnace setting ${i + 1} goes to TOOLARG${i + 1}`).join('\n') } }, null, 1).replaceAll('\\n', '\n');
const FURNACE = `---\ntype: conversation\ntitle: Furnace chat\n---\n**Me:** How do I set the furnace?\n\n**Assistant:** I write the furnace settings down.\n\n${CALL}\n\n**Me:** Thanks, and the furnace door?\n\n**Assistant:** Keep the furnace door shut, DOORLINE.\n\n${Array.from({ length: 40 }, (_, i) => `**${i % 2 ? 'Assistant' : 'Me'}:** Another word about winter number ${i}, the garden and the shed behind the house.`).join('\n\n')}\n`;
const DECOYS = Array.from({ length: 4 }, (_, i) => [`notes/furnace-${i}`, `---\ntype: note\ntitle: Furnace setting line goes ${i}\n---\nFurnace setting line goes here, number ${i}.\n`] as const);

const DIM = 1536;
/** Nearness by shared words over the whole text, so a page can be found by another chunk than the one that answers. */
function embed(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) v[Number(BigInt(Bun.hash(word)) % BigInt(DIM))]! += 1;
  const norm = Math.hypot(...v) || 1;
  return v.map(x => x / norm);
}

const slugOf = (stored: string) => `companies/acme-${stored}`;

async function build(engine: BrainEngine) {
  const put = async (slug: string, text: string, tier: TrustTier = 'operator_curated') => expect((await engine.transaction(tx => withWriteTrust(tx, { tier, origin: { channel: 'sync' } },
    () => importFromContent(tx, slug, text, { forceRechunk: true })))).status).toBe('imported');
  const saveRows = (slug: string, rows: ParsedFact[]) => maintenanceTransaction(engine, tx => tx.insertFacts(rows.map(r => ({ fact: r.claim, kind: 'fact' as const, entity_slug: slug, visibility: 'world' as const,
    source: 'chat', valid_from: new Date('2024-01-01'), row_num: r.rowNum, source_markdown_slug: slug })), { source_id: 'default' }), { tier: 'agent_written', origin: { channel: 'mcp:remember' } });
  for (const [stored, text] of [['whole', acme()], ['segments', acme(`${YARD}\n\n`)]] as const) {
    const slug = slugOf(stored);
    await engine.setConfig('pages.segmented_storage', stored === 'segments' ? 'on' : 'off');
    await put(slug, text);
    await saveRows(slug, RULES);
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', async () => {
      for (const [i, tier] of TIERS.entries()) await tx.executeRaw('UPDATE facts SET trust_tier = $1 WHERE source_markdown_slug = $2 AND row_num = $3', [tier, slug, i + 1]);
    }));
    await put(slug, text.replace(LOG, `The office is closed on Sunday.\n\n${LOG}`));
    const [page] = await engine.executeRaw<{ body_storage: string; trust_tier: string }>('SELECT body_storage, trust_tier FROM pages WHERE slug = $1', [slug]);
    expect(page).toEqual({ body_storage: stored === 'segments' ? 'segmented' : 'inline', trust_tier: 'operator_curated' });
  }
  await put('notes/labels', LABELS);
  await put('notes/depot', DEPOT, 'agent_written');
  await saveRows('notes/depot', DEPOT_ROWS);
  await put('conversations/furnace', FURNACE);
  for (const [slug, text] of DECOYS) await put(slug, text);
  const ids = await engine.executeRaw<{ id: number; row_num: number }>("SELECT id, row_num FROM facts WHERE source_markdown_slug = 'notes/depot' ORDER BY row_num");
  const id = (row: number) => Number(ids.find(r => Number(r.row_num) === row)!.id);
  await engine.executeRaw(`INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families)
    VALUES ('facts', $1, 'default', 'h-flag', 'agent_written', 1, 'flag', ARRAY['standing_instruction'])`, [String(id(20))]);
  await engine.executeRaw(`INSERT INTO trust_proposals (action, source_id, target_table, target_id, related_table, related_id, proposer)
    VALUES ('supersede_fact', 'default', 'facts', $1, 'facts', $2, 'conflict_slot')`, [id(12), id(22)]);
}

for (const kind of testBackends()) {
  describe(`rows of matching passages (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const ask = async (tool: string, args: Record<string, unknown>): Promise<Row[]> => {
      const r = await dispatchToolCall(engine, tool, { ...args, ...(tool === 'query' ? { expand: false } : {}) }, OPTS) as { content: Array<{ text: string }>; isError?: boolean };
      expect(r.isError).toBeFalsy();
      const body = JSON.parse(r.content[0]!.text) as Row[] | { results: Row[] };
      return Array.isArray(body) ? body : body.results;
    };
    const textOf = (row: Row | undefined) => row?.chunk_text ?? row?.chunk ?? '';

    beforeAll(async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIM, env: { OPENAI_API_KEY: 'sk-test' } } as never);
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(embed), values, usage: { tokens: 1 } })) as never);
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      await build(engine);
    }, 240_000);
    afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await close?.(); });

    for (const tool of TOOLS) {
      for (const stored of ['whole', 'segments']) {
        test(`${tool}: facts rows keep their own label beside the page's text (${stored})`, async () => {
          for (const query of [`${RULE} account number`, 'Acme Example supply invoices', `${RULE} 12`, `${RULE} 20 OUTSIDEROW`, 'Acme Example closing note pallet account number']) {
            const rows = (await ask(tool, { query, limit: 20 })).filter(r => r.slug === slugOf(stored));
            for (const r of rows) {
              const text = textOf(r);
              if (text.includes('AGENTROW')) expect({ query, tier: r.trust_tier, quoted: r.quoted }).not.toMatchObject({ tier: 'operator_curated' });
              if (text.includes('OUTSIDEROW')) {
                expect({ query, tier: r.trust_tier, quoted: r.quoted }).toEqual({ query, tier: 'external_untrusted', quoted: 'transcript' });
                expect(text).toContain('<external-data');
              }
              if (r.trust_tier !== 'operator_curated') expect(r.quoted).toBe('transcript');
            }
            const floored = (await ask(tool, { query, limit: 20, min_trust: 'operator_curated' })).filter(r => r.slug === slugOf(stored));
            for (const r of floored) expect(textOf(r)).not.toMatch(/AGENTROW|OUTSIDEROW/);
          }
        }, 120_000);

        test(`${tool}: the page's own text and its own rows still answer under min_trust (${stored})`, async () => {
          const own = (await ask(tool, { query: 'Acme Example closing note pallet account number', limit: 20, min_trust: 'operator_curated' })).find(r => r.slug === slugOf(stored));
          expect(own?.trust_tier).toBe('operator_curated');
          expect(textOf(own)).toContain('CLOSINGLINE');
          expect(own?.quoted).toBeUndefined();
          const row = (await ask(tool, { query: `${RULE} 5: supply invoices of pallet 5 OWNROW`, limit: 20, min_trust: 'operator_curated' })).filter(r => r.slug === slugOf(stored));
          expect(row.map(textOf).join('\n')).toContain('4204 OWNROW');
        }, 120_000);
      }

      test(`${tool}: a page that quotes a marker line keeps the text after it`, async () => {
        expect(textOf((await ask(tool, { query: 'label printer ribbon type' })).find(r => r.slug === 'notes/labels'))).toContain('ribbon type R42');
      }, 60_000);

      test(`${tool}: a passage says when a facts row in it is unconfirmed or contested, and only then`, async () => {
        const depot = async (gate: number) => {
          const row = (await ask(tool, { query: `depot gate ${gate} code ${6999 + gate}`, ...(tool === 'recall' ? {} : { fields: 'full' }) })).find(r => r.slug === 'notes/depot' && textOf(r).includes(`Depot gate ${gate}:`));
          expect(row, String(gate)).toBeDefined();
          return row!;
        };
        const flagged = await depot(20);
        expect(flagged.unconfirmed).toBe(true);
        if (tool !== 'recall') expect((await depot(22)).contested).toBeDefined();
        expect(JSON.stringify(flagged)).not.toContain('shownFactRows');
        const walk = (await ask(tool, { query: 'depot yard walk 3 lamps' })).find(r => r.slug === 'notes/depot');
        if (!textOf(walk).includes('Depot gate')) expect({ unconfirmed: walk?.unconfirmed, contested: walk?.contested }).toEqual({ unconfirmed: undefined, contested: undefined });
      }, 60_000);

      test(`${tool}: a tool call in a chat comes summarized, whatever line of it matches`, async () => {
        for (const query of ['furnace setting line goes', 'furnace setting 31', 'furnace TOOLARG44']) {
          const chat = (await ask(tool, { query, limit: 20 })).find(r => r.slug === 'conversations/furnace');
          expect(chat?.quoted, query).toBe('transcript');
          expect(textOf(chat), query).not.toMatch(/TOOLARG|goes to/);
        }
        expect(textOf((await ask(tool, { query: 'keep the furnace door shut' })).find(r => r.slug === 'conversations/furnace'))).toContain('DOORLINE');
      }, 60_000);
    }
  });
}

test('neutralizeParts summarizes a call across its parts and changes nothing else', () => {
  const lines = (text: string) => text.split(/(?<=\n)/);
  for (const text of [FURNACE, CALL, `one ${CALL} two\n${CALL}\nthree`, 'plain\n\ntext\n', `a\n\n[…]\n\n${CALL}\n\nb\n\n[…]`, '']) {
    const parts = neutralizeParts(lines(text));
    expect(parts).toHaveLength(lines(text).length);
    expect(parts.join('')).toBe(neutralizeToolCalls(text));
  }
  expect(neutralizeParts(['a\n', '\n', 'b\n'])).toEqual(['a\n', '\n', 'b\n']);
});
