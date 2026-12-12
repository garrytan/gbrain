/**
 * BrainEngine parity: remote operations that reached a member the served Rust route does not answer (round 23, ops lane).
 * Each case calls the MCP operation over http (dispatchToolCall with remote: true and a legacy token grant) on every arm and
 * compares the answer, so a served arm that refuses with engine_capability_missing is a failure.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote household_due on a brain with no household pages answers state complete with no items on every arm.
 *  - Regression: household_due ran its placement check even with no records, which reads the member list
 *    (listActiveAccessMembers, not a served remote read), so a served brain refused an empty household read with
 *    engine_capability_missing while SQL answered an empty result.
 *  - Why existing coverage misses it: household-remote.test.ts runs on PGLite only; served-remote-g1-household-members.test.ts
 *    proves only the by-id member read, because the whole operation could not run on the served arm.
 *  - Seam: none. The brain is empty; the caller is a legacy token with a default source grant.
 *
 * Contract 2: a remote ontology_dimensions (which filters private and diary facts) reads raw SQL, which the Rust engine
 * refuses; the refusal that reaches the caller names the operation and the capability, never only the raw statement.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';

const { parityTest } = parityArms(testBackends());

type Auth = { token: string; clientId: string; principal: { kind: 'legacy_token'; id: string }; sourceId: string; allowedSources: string[]; scopes: string[];
  readsUnscoped: false; createdAt: null };

async function authFor(engine: BrainEngine, name: string, scopes: string[] = ['read']): Promise<Auth> {
  const minted = await mintLegacyToken(engine, { name, scopes, sourceGrant: ['default'], takesHolders: ['world'] });
  return { token: '', clientId: minted.id, principal: { kind: 'legacy_token', id: minted.id }, sourceId: 'default', allowedSources: ['default'], scopes, readsUnscoped: false, createdAt: null };
}

/** One MCP call over http as `auth`: the parsed answer; a capability refusal is thrown so the case fails on it. */
async function http(engine: BrainEngine, tool: string, params: Record<string, unknown>, auth: Auth, refusal: 'throw' | 'return' = 'throw'): Promise<{ ok: boolean; body: any; code?: string }> {
  const result = await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', sourceId: auth.sourceId, admissionOrigin: 'interactive',
    takesHoldersAllowList: ['world'], auth } as never);
  let body: any;
  try { body = JSON.parse(result.content[0]!.text); } catch { body = { text: result.content[0]!.text }; }
  if (result.isError === true) {
    const code = String(body.code ?? body.error);
    if (code === 'engine_capability_missing' && refusal === 'throw') throw new Error(`${tool} refused: ${JSON.stringify(body)}`);
    return { ok: false, body, code };
  }
  return { ok: true, body };
}

describe('engine parity: ops r23 remote reads', () => {
  parityTest('a remote household_due on a brain with no household pages answers complete and empty, without reading the member list',
    { methods: ['listPages'] }, async (engine) => {
      const auth = await authFor(engine, 'household-reader');
      const due = await http(engine, 'household_due', { as_of: '2026-12-01' }, auth);
      expect(due.ok).toBe(true);
      expect(due.body.items ?? []).toEqual([]);
      return { ok: due.ok, state: due.body.state, items: due.body.items ?? [], counts: due.body.counts };
    });

  parityTest('a remote ontology_dimensions on an empty brain answers no dimensions, or on the Rust engine stops with a refusal that names the operation',
    { methods: ['executeRaw'] }, async (engine, backend) => {
      const auth = await authFor(engine, 'ontology-reader');
      const read = await http(engine, 'ontology_dimensions', {}, auth, 'return');
      if (!read.ok && read.code === 'engine_capability_missing') {
        expect(backend).toBe('rust');
        expect(String(read.body.message)).toContain('ontology_dimensions');
        expect(read.body.reason).toBe('raw_sql');
        throw read.body;
      }
      expect(read.ok).toBe(true);
      return read.body;
    });
});
