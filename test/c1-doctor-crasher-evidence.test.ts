import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { legacyJobAuthorityEntry } from '../src/commands/doctor/checks/legacy-job-authority.ts';
import { legacyTokenGrantsEntry } from '../src/commands/doctor/checks/legacy-token-grants.ts';
import { unscopedMultiUserTokenEntry } from '../src/commands/doctor/checks/unscoped-multi-user-token.ts';
import { memoryProposalsEntry } from '../src/commands/doctor/checks/memory-proposals.ts';
import { autoChronicleEntry } from '../src/commands/doctor/checks/auto-chronicle.ts';
import { wakeshiftEntry } from '../src/commands/doctor/checks/wakeshift.ts';
import { writeGateHoldAmbiguousEntry } from '../src/commands/doctor/checks/write-gate-hold-ambiguous.ts';

const refusal = Object.assign(new Error('not served'), { code: 'engine_capability_missing' });
const context = (engine: object) => ({ engine, args: [], remote: true } as unknown as DoctorContext);
const refusing = (error: unknown = refusal, sql: string[] = []) => ({
  executeRaw: async (query: string) => { sql.push(query); throw error; },
  getConfig: async () => null,
  capabilities: new Set(),
});
const baselineSqlHashes: Record<string, string> = {
  "legacy-job-authority.ts": "dd8dfccc90b0c5d7532461860232da164376e37fef48adee75082b51a58bb32c",
  "legacy-token-grants.ts": "b791c32fba3b9cbb22c677037e0c2ac24e5b4386917d94174f6f2054dcd52af9",
  "unscoped-multi-user-token.ts": "573c36302ae62659abd7cab35fd6983074a330a513332cb2bdef12d4aef64595",
  "memory-proposals.ts": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
  "auto-chronicle.ts": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
  "wakeshift.ts": "25884b17a4fb8984f1ead76fb7b42b45c0bd2f34838c7ef0ae1b931631ced60c",
  "write-gate-hold-ambiguous.ts": "732ec8ac3bb2789778968deb7ff7ff6e2909339e5f0f152815c18ae5d24db170"
};
const sqlLiterals = (source: string) => (source.match(/`(?:SELECT|WITH)[\s\S]*?`|'SELECT[^']*'/g) ?? []).sort();

const routes = [
  ['legacy job authority', legacyJobAuthorityEntry, 'legacy-job-authority.ts'],
  ['legacy token grants', legacyTokenGrantsEntry, 'legacy-token-grants.ts'],
  ['unscoped multi-user token', unscopedMultiUserTokenEntry, 'unscoped-multi-user-token.ts'],
  ['memory proposals', memoryProposalsEntry, 'memory-proposals.ts'],
  ['auto chronicle', autoChronicleEntry, 'auto-chronicle.ts'],
  ['wakeshift', wakeshiftEntry, 'wakeshift.ts'],
  ['write gate hold ambiguous', writeGateHoldAmbiguousEntry, 'write-gate-hold-ambiguous.ts'],
] as const;

describe('doctor Route B capability evidence', () => {
  test.each(routes)('%s entry reports typed refusal as literal unknown', async (_label, entry) => {
    const sql: string[] = [];
    const checks = await entry.run(context(refusing(refusal, sql))) as Array<{ status: string; message: string; details?: Record<string, unknown> }>;
    const warnings = checks.filter(check => check.details?.reason === 'engine_capability_missing');
    expect(warnings.length).toBeGreaterThan(0);
    for (const check of warnings) {
      expect(check.status).toBe('warn');
      expect(check.message).toContain('unknown, not zero');
      expect(check.details).toMatchObject({ health: 'unknown', count: 'unknown' });
    }
    expect(sql.length).toBeGreaterThan(0);
  });

  test.each(routes)('%s preserves its production SQL bytes', (_label, _entry, file) => {
    // test-reads-source-ok[raw-bytes]: the route contract intentionally locks every production SQL literal byte.
    const current = readFileSync(`src/commands/doctor/checks/${file}`, 'utf8');
    expect(createHash('sha256').update(JSON.stringify(sqlLiterals(current))).digest('hex')).toBe(baselineSqlHashes[file]);
  });

  test.each(routes.filter(([, entry]) => entry !== writeGateHoldAmbiguousEntry))('%s preserves ordinary error identity', async (_label, entry) => {
    const ordinary = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    await expect(entry.run(context(refusing(ordinary)))).rejects.toBe(ordinary);
  });

  test('write gate hold ambiguous preserves its established ordinary-error fallback', async () => {
    const ordinary = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    const checks = await writeGateHoldAmbiguousEntry.run(context(refusing(ordinary)));
    expect(checks).toEqual([{ name: 'write_gate_hold_ambiguous', status: 'warn', message: 'Could not list held writes that could not be tied to one page: connection reset', fix_unavailable_reason: 'check_errored' }]);
  });

  test('enabled chronicle ledger refusal leaves independent config and acknowledgement checks visible', async () => {
    const engine = refusing(refusal) as { getConfig: (key: string) => Promise<string | null>; executeRaw: (query: string) => Promise<never> };
    engine.getConfig = async key => key === 'auto_chronicle' ? 'true' : null;
    const checks = await autoChronicleEntry.run(context(engine)) as Array<{ name: string; details?: Record<string, unknown> }>;
    expect(checks.some(check => check.name === 'auto_chronicle' && check.details?.reason === 'engine_capability_missing')).toBe(true);
    expect(checks.some(check => check.name === 'chronicle_config_invalid')).toBe(true);
    expect(checks.some(check => check.name === 'auto_chronicle_default_on')).toBe(true);
  });

  test('disabled wakeshift pending-forget refusal remains unknown rather than disabled-by-choice', async () => {
    const [check] = await wakeshiftEntry.run(context(refusing())) as Array<{ status: string; details?: Record<string, unknown> }>;
    expect(check.status).toBe('warn');
    expect(check.details).toMatchObject({ reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' });
  });

  test('late unscoped refusal warns only when no known finding exists', async () => {
    let call = 0;
    const engine = {
      capabilities: new Set(),
      getConfig: async (key: string) => key === 'access.serves' ? 'several' : null,
      listActiveAccessMembers: async () => { call++; return []; },
      executeRaw: async () => {
        call++;
        if (call === 1) return [];
        if (call === 2) return [{ id: 'token', name: 'token', scopes: 'read' }];
        throw refusal;
      },
    };
    const [check] = await unscopedMultiUserTokenEntry.run(context(engine)) as Array<{ status: string; details?: Record<string, unknown> }> ;
    expect(check.status).toBe('warn');
    expect(check.details).toMatchObject({ reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' });
  });

  test('late refusal does not erase a known legacy authority failure', async () => {
    let calls = 0;
    const engine = {
      capabilities: new Set(),
      executeRaw: async () => {
        calls++;
        if (calls === 1) return [{ id: 1, status: 'waiting', submission_authority: 'unsupported', legacy_authority_is_null: false }];
        if (calls < 4) return [];
        throw refusal;
      },
    };
    const [check] = await legacyJobAuthorityEntry.run(context(engine)) as Array<{ status: string; message: string }>;
    expect(check.status).toBe('fail');
    expect(check.message).toContain('unsupported');
  });
});

test('late authority refusal retains the known blocking fail and marks supporting evidence unknown', async () => {
  let call = 0;
  const engine = { capabilities: new Set(), executeRaw: async () => {
    call++;
    if (call === 1) return [{ id: 1, status: 'waiting', submission_authority: 'unsupported', legacy_authority_is_null: false }];
    throw refusal;
  } };
  const [check] = await legacyJobAuthorityEntry.run(context(engine)) as Array<{ status: string; details: Record<string, unknown> }>;
  expect(check.status).toBe('fail');
  expect(check.details).toMatchObject({ unsupported: 1, reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' });
});

test('late unscoped refusal retains a preceding credential exposure finding', async () => {
  let call = 0;
  const engine = { capabilities: new Set(), getConfig: async (key: string) => key === 'access.serves' ? 'several' : null, listActiveAccessMembers: async () => { call++; return []; }, executeRaw: async () => {
    call++;
    if (call === 1) return [];
    if (call === 2) return [{ id: 'one', name: 'one', scopes: ['read'], source_grant: null, permissions: { source_id: 'first' } }, { id: 'two', name: 'two', scopes: ['read'], source_grant: null, permissions: { source_id: 'second' } }];
    if (call === 3) return [];
    if (call === 4) return [{ source_id: 'first', chat_pages: 2, channels: 2 }];
    throw refusal;
  } };
  const [check] = await unscopedMultiUserTokenEntry.run(context(engine)) as Array<{ status: string; details: Record<string, unknown> }>;
  expect(check.status).toBe('warn');
  expect(check.details).toMatchObject({ flagged_count: 1, reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' });
});

test('late wakeshift member refusal retains an already-known dead-watch warning', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { encodeWakeshiftKey } = await import('../src/core/wakeshift/client.ts');
  const { resetWakeshiftEnvKeyForTests } = await import('../src/core/wakeshift/config.ts');
  const { withEnv } = await import('./helpers/with-env.ts');
  const home = mkdtempSync(join(tmpdir(), 'c1-wakeshift-late-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  const key = encodeWakeshiftKey(Buffer.alloc(32, 7));
  writeFileSync(join(home, '.gbrain', 'wakeshift.key'), `${key}\n`, { mode: 0o600 });
  chmodSync(join(home, '.gbrain', 'wakeshift.key'), 0o600);
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', wakeshift: { enabled: true } }), { mode: 0o600 });
  try {
    await withEnv({ GBRAIN_HOME: home, WAKESHIFT_API_KEY: undefined }, async () => {
      resetWakeshiftEnvKeyForTests();
      let call = 0;
      const engine = { capabilities: new Set(), executeRaw: async () => {
        call++;
        if (call === 1) return [{ state: 'dead', id_reused: false, n: 1 }];
        throw refusal;
      } };
      const [check] = await wakeshiftEntry.run(context(engine)) as Array<{ status: string; message: string; details: Record<string, unknown> }>;
      expect(check.status).toBe('warn');
      expect(check.message).toContain('died');
      expect(check.details).toMatchObject({ known_finding: true, reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' });
    });
  } finally { resetWakeshiftEnvKeyForTests(); rmSync(home, { recursive: true, force: true }); }
});

test('late unscoped stdio configuration refusal retains the credential finding with standard unknown evidence', async () => {
  let call = 0;
  const engine = {
    capabilities: new Set(),
    getConfig: async (key: string) => {
      if (key === 'access.serves') return 'several';
      if (key === 'mcp.stdio_may_act_for') throw refusal;
      return null;
    },
    listActiveAccessMembers: async () => { call++; return []; },
    executeRaw: async () => {
      call++;
      if (call === 1) return [];
      if (call === 2) return [{ id: 'one', name: 'one', scopes: ['read'], source_grant: null, permissions: { source_id: 'first' } }];
      if (call === 3) return [];
      return [{ source_id: 'first', chat_pages: 2, channels: 2 }];
    },
  };
  const [check] = await unscopedMultiUserTokenEntry.run(context(engine)) as Array<{ status: string; message: string; details: Record<string, unknown> }>;
  expect(check.status).toBe('warn');
  expect(check.message).toContain('unknown, not zero');
  expect(check.details).toMatchObject({ flagged_count: 1, reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' });
});

test('late queued-spend refusal retains known authority failure with standard unknown evidence', async () => {
  let call = 0;
  const engine = { capabilities: new Set(), executeRaw: async () => {
    call++;
    if (call === 1) return [{ id: 1, status: 'waiting', submission_authority: 'unsupported', legacy_authority_is_null: false }];
    if (call === 2 || call === 3) return [];
    throw refusal;
  } };
  const [check] = await legacyJobAuthorityEntry.run(context(engine)) as Array<{ status: string; message: string; details: Record<string, unknown> }>;
  expect(check.status).toBe('fail');
  expect(check.message).toContain('unknown, not zero');
  expect(check.details).toMatchObject({ unsupported: 1, reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' });
});

test('terminal authority refusal retains successfully read active IDs without a terminal zero', async () => {
  let call = 0;
  const engine = { capabilities: new Set(), executeRaw: async () => {
    call++;
    if (call === 1) return [{ id: 1, status: 'waiting', submission_authority: 'unsupported', legacy_authority_is_null: false }];
    if (call === 2) return [{ id: 42 }];
    throw refusal;
  } };
  const [check] = await legacyJobAuthorityEntry.run(context(engine)) as Array<{ details: Record<string, unknown> }>;
  expect(check.details.active_ids).toEqual([42]);
  expect(check.details).not.toHaveProperty('terminal_keyed');
  expect(check.details).not.toHaveProperty('terminal_keyed_total');
});

test('unreadable stdio audience does not add an inferred installed-bot finding beside a proven credential finding', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { withEnv } = await import('./helpers/with-env.ts');
  const home = mkdtempSync(join(tmpdir(), 'c1-unscoped-stdio-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'agent-instructions.json'), JSON.stringify({ entries: [{ harness: 'openclaw', path: join(home, 'SOUL.md'), status: 'installed', block_version: 1, access: { kind: 'mcp', server: 'gbrain' }, writer: 'gbrain setup openclaw' }] }));
  try {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      let call = 0;
      const engine = {
        capabilities: new Set(),
        getConfig: async (key: string) => {
          if (key === 'access.serves') return 'several';
          if (key === 'mcp.stdio_may_act_for') throw refusal;
          return null;
        },
        listActiveAccessMembers: async () => { call++; return []; },
        executeRaw: async () => {
          call++;
          if (call === 1) return [];
          if (call === 2) return [{ id: 'token', name: 'token', scopes: ['read'], source_grant: null, permissions: { source_id: 'first' } }];
          if (call === 3) return [];
          return [{ source_id: 'first', chat_pages: 2, channels: 2 }];
        },
      };
      const checks = await unscopedMultiUserTokenEntry.run({ ...context(engine), remote: false });
      if (!Array.isArray(checks)) throw new Error('Expected exposure checks, not STOP_DOCTOR');
      const check = checks[0]!;
      const flagged = check.details?.flagged as Array<{ subject: { kind: string } }>;
      expect(flagged).toHaveLength(1);
      expect(flagged[0]).toMatchObject({ subject: { kind: 'legacy_token', name: 'token' }, reasons: ['multi_channel_chat'], read_sources: ['first'], chat_sources: ['first'], chat_pages: 2, channels: 2 });
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('late wakeshift cron refusal retains the known terms-required finding', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { encodeWakeshiftKey } = await import('../src/core/wakeshift/client.ts');
  const { resetWakeshiftEnvKeyForTests } = await import('../src/core/wakeshift/config.ts');
  const { withEnv } = await import('./helpers/with-env.ts');
  const home = mkdtempSync(join(tmpdir(), 'c1-wakeshift-terms-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  const key = encodeWakeshiftKey(Buffer.alloc(32, 8));
  writeFileSync(join(home, '.gbrain', 'wakeshift.key'), `${key}\n`, { mode: 0o600 });
  chmodSync(join(home, '.gbrain', 'wakeshift.key'), 0o600);
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', wakeshift: { enabled: true } }), { mode: 0o600 });
  try {
    await withEnv({ GBRAIN_HOME: home, WAKESHIFT_API_KEY: undefined }, async () => {
      resetWakeshiftEnvKeyForTests();
      let call = 0;
      const engine = { capabilities: new Set(), executeRaw: async () => {
        call++;
        if (call === 1) return [];
        if (call === 2) return [{ n: 1 }];
        throw refusal;
      } };
      const [check] = await wakeshiftEntry.run(context(engine)) as Array<{ status: string; message: string; details: Record<string, unknown> }>;
      expect(check.status).toBe('warn');
      expect(check.message).toContain('every watch refuses');
      expect(check.details).toMatchObject({ live_members: 1, terms_set: false, reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' });
      expect(check.details).not.toHaveProperty('unregistered_crons_7d');
    });
  } finally { resetWakeshiftEnvKeyForTests(); rmSync(home, { recursive: true, force: true }); }
});
