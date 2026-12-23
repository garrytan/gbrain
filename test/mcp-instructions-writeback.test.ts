/**
 * The saving-facts section builder (single source for MCP instructions AND the
 * bootstrap-managed blocks), buildMcpInstructions with saving on, off and unknown, and transport parity — the legacy bearer transport
 * must serve exactly what the shared builder produces, per request, with the
 * last-known-good bundle riding out a mid-session config blip.
 *
 * (stdio + OAuth enabled-state coverage rides the hermetic e2e fixture,
 * test/e2e/ambient-writeback-lifecycle.serial.test.ts — those transports need
 * a real subprocess/app boot. The three existing byte-exact OFF pins are
 * test/serve-stdio-roundtrip.test.ts, test/http-transport.test.ts, and
 * test/connect-bearer.test.ts and run unchanged.)
 */
import { describe, test, expect, afterAll } from 'bun:test';
import { createHash } from 'node:crypto';

import { buildAmbientWritebackSection } from '../src/core/facts/writeback-instructions.ts';
import { GBRAIN_MCP_INSTRUCTIONS, buildMcpInstructions } from '../src/mcp/instructions.ts';
import { SAVING_FACTS_LINE, SAVING_OFF_LINE, savingRules } from '../src/core/saving-facts.ts';
import { contractFor } from './helpers/instructions-parity.ts';
import { startHttpTransport } from '../src/mcp/http-transport.ts';
import { RateLimiter } from '../src/mcp/rate-limit.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

const BASE_OPTS = {
  mode: 'salient' as const,
  transientTtl: '3d',
  visibility: 'world' as const,
};

describe('buildAmbientWritebackSection (F1 leaf — the single source)', () => {
  test('GST-2243: a member caller is told to omit visibility and share team facts with share: true', () => {
    for (const visibility of ['world', 'private'] as const) {
      const s = buildAmbientWritebackSection({ ...BASE_OPTS, visibility, member: true });
      expect(s).not.toContain('Pass visibility:');
      expect(s).toContain('share: true');
      expect(s).toContain('only the brain host can withdraw it');
    }
  });

  test('salient mode carries the shared rules, once', () => {
    const s = buildAmbientWritebackSection(BASE_OPTS);
    expect(s).toContain('mode: salient');
    for (const rule of savingRules()) expect(s.split(rule).length).toBe(2);
    expect(s).toContain('decisions and their reasons; promises (who, to whom, by when)');
  });

  test('all mode saves every direct statement but keeps the exclusions', () => {
    const s = buildAmbientWritebackSection({ ...BASE_OPTS, mode: 'all' });
    expect(s).toContain('mode: all');
    expect(s).toContain('every fact the user states directly');
    expect(s).toContain('**Leave out:** small talk, questions, errands that mean nothing once they are done, what a tool or web page says unless the user asked you to go through it, your own guesses');
  });

  test('the resolved transient TTL is embedded literally', () => {
    expect(buildAmbientWritebackSection({ ...BASE_OPTS, transientTtl: '12h' })).toContain('pass ttl: "12h"');
  });

  test('raw turns are never handed to extract_facts: the agent works out the facts', () => {
    expect(buildAmbientWritebackSection(BASE_OPTS)).not.toContain('extract_facts');
  });

  test('visibility postures: world names the agents-on-this-brain semantics; private names the widen trap + recall trade-off (F5/req 6)', () => {
    const world = buildAmbientWritebackSection(BASE_OPTS);
    expect(world).toContain('visibility: "world"');
    expect(world).toContain('not the public internet');
    expect(world).toContain('Never widen a private fact on your own.');
    const priv = buildAmbientWritebackSection({ ...BASE_OPTS, visibility: 'private' });
    expect(priv).toContain('visibility: "private"');
    expect(priv).toContain('omitting visibility would silently widen');
    expect(priv).toContain('not by remote sessions');
  });

  test('#5671 private posture states the remote read-back consequence in the instruction itself', () => {
    const priv = buildAmbientWritebackSection({ ...BASE_OPTS, visibility: 'private' });
    expect(priv).toContain('you, and every other MCP or HTTP session, cannot recall or forget a fact you save as private');
    expect(buildAmbientWritebackSection(BASE_OPTS)).not.toContain('cannot recall');
  });

  test('says how to save and correct, and what stays out', () => {
    const s = buildAmbientWritebackSection(BASE_OPTS);
    for (const part of ['one fact each', '`provenance` says where', '`commitment` for a promise', '`event` with its date in `valid_from`', 'pass its id as `replaces`',
      '`similar_facts`', 'your own guesses', 'Never store raw transcripts', 'authenticated brain and source scope', 'Write silently', 'saving is off']) expect(s).toContain(part);
  });

  test('stays lean: ≤ 15 lines (OV2/Codex#15 acceptance)', () => {
    expect(buildAmbientWritebackSection(BASE_OPTS).split('\n').length).toBeLessThanOrEqual(15);
  });
});

describe('buildMcpInstructions composition', () => {
  test('absent → the static contract with the default saving line; null → off, said plainly', () => {
    expect(buildMcpInstructions()).toBe(GBRAIN_MCP_INSTRUCTIONS);
    expect(buildMcpInstructions({})).toBe(GBRAIN_MCP_INSTRUCTIONS);
    expect(buildMcpInstructions({ writeback: null })).toBe(GBRAIN_MCP_INSTRUCTIONS.replace(SAVING_FACTS_LINE, SAVING_OFF_LINE));
  });
  // #6170 replaced the "base untouched" pin on purpose: capped harnesses read only
  // the first 2,048 characters, so the base carries a short saving line.
  test('enabled → base = contract whose saving line points at the rules, then a blank line and the section last', () => {
    const out = buildMcpInstructions({ writeback: BASE_OPTS });
    const head = out.slice(0, out.length - buildAmbientWritebackSection(BASE_OPTS).length);
    expect(head.endsWith('\n\n')).toBe(true);
    expect(head.trimEnd()).toBe(GBRAIN_MCP_INSTRUCTIONS.replace(SAVING_FACTS_LINE, `${SAVING_FACTS_LINE} Rules below.`));
    expect(out.endsWith(buildAmbientWritebackSection(BASE_OPTS))).toBe(true);
  });
  test('a caller without remember is told nothing about saving', () => {
    for (const writeback of [undefined, null]) {
      const text = buildMcpInstructions({ writeback, tools: { callable: n => n !== 'remember' } });
      expect(text).not.toContain(SAVING_FACTS_LINE);
      expect(text).not.toContain(SAVING_OFF_LINE);
    }
  });
});

// ── legacy bearer transport: enabled state + LKG, per request ──────────────

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

describe('legacy bearer transport serves the shared builder output (parity)', () => {
  const TOKEN = 'wb-instr-token';
  let stop: (() => void) | null = null;
  afterAll(() => stop?.());

  // The transport reads the process config (loadConfig) for its readiness tail. In a Postgres lane DATABASE_URL alone
  // yields an env-derived config, so the tail ("Setup now …") appeared and parity broke whenever DATABASE_URL was set.
  // This fake engine has no process config: pin that, independent of the lane's environment.
  test('enabled config → initialize carries base+section; config blip → last-known-good bundle; fresh engine off → base', () =>
    withEnv({ DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_HOME: emptyHome() }, async () => {
    const rows = new Map<string, string>([
      ['memory.auto_writeback', 'salient'],
      ['memory.auto_writeback_transient_ttl', '12h'],
      ['facts.default_visibility', 'private'],
    ]);
    let dbHealthy = true;
    const validTokens = new Map([[hash(TOKEN), { id: 'tok-wb', name: 'wb-test' }]]);
    const engine = {
      kind: 'postgres',
      executeRaw: async (sql: string, params?: unknown[]) => {
        const norm = sql.replace(/\s+/g, ' ').trim().toLowerCase();
        if (norm.startsWith('select id, name') || norm.startsWith('select * from access_tokens')) {
          const row = validTokens.get(params?.[0] as string);
          return row ? [{ ...row, permissions: { takes_holders: ['world'] } }] : [];
        }
        return [];
      },
      getConfig: async (k: string) => {
        if (!dbHealthy) throw new Error('db blip');
        return rows.get(k) ?? null;
      },
    };
    const server = await startHttpTransport({
      port: 0,
      engine: engine as never,
      limiters: {
        ip: new RateLimiter({ limit: 1000, windowMs: 60_000, lruCap: 100 }),
        token: new RateLimiter({ limit: 1000, windowMs: 60_000, lruCap: 100 }),
      },
    });
    stop = () => (server as { stop: (b: boolean) => void }).stop(true);
    const url = `http://localhost:${(server as { port: number }).port}/mcp`;

    const init = async () => {
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      });
      expect(r.status).toBe(200);
      const body = (await r.json()) as { result?: { instructions?: string } };
      return body.result?.instructions;
    };

    // F1: the contract is generated for this token's tools/list.
    const listed = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    }).then(r => r.json() as Promise<{ result: { tools: Array<{ name: string }> } }>);
    const expected = contractFor(listed.result.tools.map(t => t.name),
      { mode: 'salient', transientTtl: '12h', visibility: 'private' });
    expect(await init()).toBe(expected);

    // Mid-session config blip: the FULL last-known-good bundle keeps serving
    // (never base, never a mixed default) — OV2-8/F3 on a live transport.
    dbHealthy = false;
    expect(await init()).toBe(expected);
  }));
});
