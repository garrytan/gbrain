/** Required per-entity privacy atomicity proof. A supported write must succeed; a later injected fault must roll back that entity. No typed refusal is accepted as coverage. */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { createSource, parityArms, resetArm, type ParityBackend } from './engine-parity/harness.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
const { arms } = parityArms(testBackends());
const SRC = 'work';
async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, SRC);
  await addMember(engine, 'bob-example');
  await engine.putPage('notes/lunch', { type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {} } as never, { sourceId: SRC });
}

async function extract(engine: BrainEngine, member: string, text: string, sourceSlug = 'notes/lunch', onToken?: (id: string) => void): Promise<{ outcome: string; reply: string }> {
  const minted = await mintLegacyToken(engine, { name: `k-${member}-extract-${Math.random().toString(36).slice(2)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] });
  onToken?.(minted.id);
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
  return dispatchToolCall(engine, 'extract_entities', { text, source_slug: sourceSlug }, { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] })
    .then(out => {
      const reply = out.content.map(c => c.text).join('');
      return { outcome: out.isError ? String((JSON.parse(reply) as { code?: unknown }).code) : 'written', reply };
    }, (e: { code?: string; message?: string }) => ({ outcome: String(e.code), reply: String(e.message) }));
}

async function mentionWrites(engine: BrainEngine, slug: string): Promise<{ timeline: number; links: number }> {
  // A read that fails fails the test: it never reads as no rows.
  const rows = await engine.getTimeline(slug, { limit: 100, sourceId: SRC } as never);
  const links = await engine.getLinks(slug, { sourceId: SRC } as never);
  return { timeline: rows.filter(r => r.source === 'notes/lunch' || String(r.summary).includes('Lunch')).length,
    links: links.filter(l => l.to_slug === 'notes/lunch').length };
}

/** The entity result extract_entities' reply gives for `slug`. */
function entityResult(reply: string, slug: string): Record<string, unknown> | null {
  try {
    const body = JSON.parse(reply) as { results?: Record<string, unknown>[]; entities?: Record<string, unknown>[] };
    return (body.results ?? body.entities ?? []).find(r => r.slug === slug) ?? null;
  } catch { return null; }
}

const FIVE = ['Ann Example', 'Ben Example', 'Cy Example', 'Dee Example', 'Eve Example'];
const FIVE_TEXT = `Lunch with ${FIVE.join(', ')} went well.`;
const fiveSlug = (name: string) => `people/${name.toLowerCase().replace(' ', '-')}`;

/**
 * What each of the five entities holds, read by an independent reader: a second engine connected to the same brain
 * (Postgres, Rust), which reads only committed rows and never the call's own wrapped engine, or on PGLite (one
 * connection) the arm's engine once every wrapper is removed. A read that fails fails the test. Each entity is
 * 'whole' (its page, one timeline entry and one backlink), 'absent' (none of them) or the partial state it was left in.
 */
async function fiveState(arm: { engine: BrainEngine; sameBrain?: () => Promise<BrainEngine>; backend: ParityBackend }): Promise<Record<string, string>> {
  const reader = arm.backend === 'pglite' ? arm.engine : await arm.sameBrain!();
  try {
    const out: Record<string, string> = {};
    for (const name of FIVE) {
      const slug = fiveSlug(name);
      const page = await reader.getPage(slug, { sourceId: SRC });
      const { timeline, links } = page ? await mentionWrites(reader, slug) : { timeline: 0, links: 0 };
      out[slug] = page && timeline === 1 && links === 1 ? 'whole' : !page ? 'absent' : `page, ${timeline} timeline, ${links} links`;
    }
    return out;
  } finally { if (reader !== arm.engine) await reader.disconnect(); }
}

/** `engine.method`, replaced for the call: inherited by the transaction engines the call opens on it (PGLite, Postgres). */
function overrideMethod(engine: BrainEngine, name: string, wrap: (original: (...args: unknown[]) => Promise<unknown>) => (this: unknown, ...args: unknown[]) => Promise<unknown>): () => void {
  const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = target[name]!;
  target[name] = wrap(original);
  return () => { target[name] = original; };
}

describe('engine parity: one entity commits whole or not at all (B2, C2, D2, F2 atomicity)', () => {
  test('a fault saving entity 3 of 5 refuses the call there: entities 1-2 stay whole, 3-5 are absent, the error names 1-2, and a rerun makes no copies, on every arm', async () => {
    const third = fiveSlug(FIVE[2]!);
    const got: unknown[] = [], want: unknown[] = [];
    // Every arm runs before the one comparison, so a failure shows what each arm stored.
    for (const arm of arms()) {
      await resetArm(arm);
      await seed(arm.engine, arm.backend);
      let faults = 0;
      // A fault in the third entity's timeline step, inside the transaction that saves the entity.
      const restore = overrideMethod(arm.engine, 'addTimelineEntry', original => async function (this: unknown, ...args: unknown[]) {
        if (args[0] === third) { faults++; throw new Error('timeline write fault'); }
        return original.apply(this, args);
      });
      let refused: { outcome: string; reply: string };
      try { refused = await extract(arm.engine, 'bob-example', FIVE_TEXT); } finally { restore(); }
      const afterFault = await fiveState(arm);
      // The rerun updates the two written entities and writes the other three, each once.
      const rerun = await extract(arm.engine, 'bob-example', FIVE_TEXT);
      got.push({ backend: arm.backend, faulted: faults > 0, outcome: refused.outcome,
        namesWritten: refused.reply.includes(`2 of 5 entities were written before ${FIVE[2]}: ${fiveSlug(FIVE[0]!)}, ${fiveSlug(FIVE[1]!)}`),
        afterFault, rerun: rerun.outcome, actions: FIVE.map(name => entityResult(rerun.reply, fiveSlug(name))?.action), afterRerun: await fiveState(arm) });
      want.push({ backend: arm.backend, faulted: true, outcome: 'internal_error', namesWritten: true,
        afterFault: { [fiveSlug(FIVE[0]!)]: 'whole', [fiveSlug(FIVE[1]!)]: 'whole', [third]: 'absent', [fiveSlug(FIVE[3]!)]: 'absent', [fiveSlug(FIVE[4]!)]: 'absent' },
        rerun: 'written', actions: ['updated', 'updated', 'created', 'created', 'created'], afterRerun: Object.fromEntries(FIVE.map(name => [fiveSlug(name), 'whole'])) });
    }
    expect(got).toEqual(want);
    expect(arms().length).toBeGreaterThan(0);
  }, 180_000);

});
