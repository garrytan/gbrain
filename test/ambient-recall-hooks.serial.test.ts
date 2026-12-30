/**
 * Ambient recall — Layer 3 boundary runtime (issue #1): the context_pack IPC
 * kind, the PreCompact banking hook, the session-start pack arm, and the
 * compact_boundary transcript signal. In-process IPC servers (never a spawned
 * serve), same seams as hook-command.serial.test.ts. Serial: env + sockets.
 */
import { withEnv } from './helpers/with-env.ts';
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runHook, readHeartbeatTail } from '../src/commands/hook.ts';
import { ownSessionClaim } from '../src/commands/hook-own-session-claim.ts';
import {
  ensureIpcSecret,
  resolveSocketPath,
  startResolveIpcServer,
  requestContextPack,
  IPC_UNAVAILABLE,
  type ContextPackRequest,
  type ContextPackResponse,
} from '../src/core/context/resolve-ipc.ts';
import type { WindowTurn } from '../src/core/context/entity-salience.ts';
import { parseTranscript } from '../src/core/transcripts/claude-code-jsonl.ts';

const FIXTURE = join(import.meta.dir, 'fixtures', 'conversation-formats', 'claude-code.jsonl');
const ENV_KEYS = ['GBRAIN_HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_SOURCE', 'GBRAIN_HOOKS'] as const;

let tmp: string;
let saved: Record<string, string | undefined>;
let servers: net.Server[] = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'gb-ar-'));
  saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.GBRAIN_HOME = tmp;
});

afterEach(() => {
  for (const s of servers) {
    try { s.close(); } catch { /* noop */ }
  }
  servers = [];
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

const home = () => join(tmp, '.gbrain');

function writePgliteConfig(dataDir: string): void {
  mkdirSync(home(), { recursive: true });
  writeFileSync(join(home(), 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dataDir }));
}

/** A Postgres brain carrying a LEFTOVER database_path (e.g. a pglite→postgres migration). */
function writePostgresConfigWithLeftoverPath(dataDir: string): void {
  mkdirSync(home(), { recursive: true });
  writeFileSync(join(home(), 'config.json'), JSON.stringify({ engine: 'postgres', database_path: dataDir }));
}

function collectStdout(): { io: { write: (s: string) => void }; get: () => string } {
  let buf = '';
  return { io: { write: (s: string) => { buf += s; } }, get: () => buf };
}

/** In-process v2 IPC server with a canned context_pack block. */
async function startPackServer(opts: {
  dataDir: string;
  blockText?: string | null;
  onRequest?: (req: ContextPackRequest) => void;
}): Promise<void> {
  mkdirSync(opts.dataDir, { recursive: true });
  const secret = ensureIpcSecret(opts.dataDir);
  const server = await startResolveIpcServer(
    resolveSocketPath(opts.dataDir),
    {
      resolve: async () => null,
      context_pack: async (req) => {
        opts.onRequest?.(req);
        if (opts.blockText == null) return null;
        return { text: opts.blockText, pointers: [], factsCount: 0, mode: 'pack' as const };
      },
    },
    { secret },
  );
  expect(server).not.toBeNull();
  servers.push(server!);
}

// ── IPC context_pack kind ───────────────────────────────────────────────────

describe('context_pack over IPC', () => {
  test('round-trips a block; bankOnly + window + sessionId pass through', async () => {
    const dataDir = join(tmp, 'data');
    let seen: ContextPackRequest | undefined;
    await startPackServer({ dataDir, blockText: 'PACKED', onRequest: (r) => { seen = r; } });
    const secret = ensureIpcSecret(dataDir);
    const res = await requestContextPack(resolveSocketPath(dataDir), {
      secret,
      sessionId: 'sess-9',
      window: [{ role: 'user', text: 'talk about acme-example' }],
      bankOnly: false,
      trigger: 'session-start:startup',
    });
    expect(res).not.toBe(IPC_UNAVAILABLE);
    const resp = res as ContextPackResponse;
    expect(resp.ok).toBe(true);
    expect(resp.protocol).toBe(2);
    expect(resp.block?.text).toBe('PACKED');
    expect(seen?.sessionId).toBe('sess-9');
    expect(seen?.window?.length).toBe(1);
    expect(seen?.trigger).toBe('session-start:startup');
  });

  test('wrong secret → unauthorized (fail closed)', async () => {
    const dataDir = join(tmp, 'data');
    await startPackServer({ dataDir, blockText: 'X' });
    const res = await requestContextPack(resolveSocketPath(dataDir), { secret: 'wrong' });
    const resp = res as ContextPackResponse;
    expect(resp.ok).toBe(false);
    expect(resp.error).toBe('unauthorized');
  });

  test('server without a context_pack handler → unsupported_kind', async () => {
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    const secret = ensureIpcSecret(dataDir);
    const server = await startResolveIpcServer(
      resolveSocketPath(dataDir),
      { resolve: async () => null },
      { secret },
    );
    servers.push(server!);
    const res = await requestContextPack(resolveSocketPath(dataDir), { secret });
    const resp = res as ContextPackResponse;
    expect(resp.ok).toBe(false);
    expect(resp.error).toBe('unsupported_kind');
  });

  test('no server → IPC_UNAVAILABLE (never throws)', async () => {
    const res = await requestContextPack(join(tmp, 'nope', '.gbrain-resolve.sock'), { secret: 's' });
    expect(res).toBe(IPC_UNAVAILABLE);
  });

  test('source binding fails closed: cross-source request → source_mismatch', async () => {
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    const secret = ensureIpcSecret(dataDir);
    const server = await startResolveIpcServer(
      resolveSocketPath(dataDir),
      { resolve: async () => null, context_pack: async () => ({ text: 'X', pointers: [], factsCount: 0 }) },
      { secret, boundSourceId: 'brain-a' },
    );
    servers.push(server!);
    const res = await requestContextPack(resolveSocketPath(dataDir), { secret, sourceId: 'brain-b' });
    const resp = res as ContextPackResponse;
    expect(resp.ok).toBe(false);
    expect(resp.error).toBe('source_mismatch');
  });

  test('handler that exceeds the server backstop → server_budget degrade, never a hang', async () => {
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    const secret = ensureIpcSecret(dataDir);
    const server = await startResolveIpcServer(
      resolveSocketPath(dataDir),
      {
        resolve: async () => null,
        context_pack: async () => {
          await new Promise((r) => setTimeout(r, 60_000));
          return { text: 'late', pointers: [], factsCount: 0 };
        },
      },
      { secret },
    );
    servers.push(server!);
    const res = await requestContextPack(resolveSocketPath(dataDir), { secret }, { timeoutMs: 5000 });
    const resp = res as ContextPackResponse;
    expect(resp.ok).toBe(true);
    expect(resp.block).toBeNull();
    expect(resp.degradedReason).toBe('server_budget');
  }, 10_000);

  test('a pack assembled before the backstop is returned with server_budget when later handler work runs past it', async () => {
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    const secret = ensureIpcSecret(dataDir);
    const server = await startResolveIpcServer(
      resolveSocketPath(dataDir),
      {
        resolve: async () => null,
        context_pack: async (_req, progress) => {
          if (progress) progress.assembled = { text: 'ASSEMBLED-PACK', pointers: [], factsCount: 0 };
          await new Promise((r) => setTimeout(r, 60_000));
          return { text: 'late', pointers: [], factsCount: 0 };
        },
      },
      { secret },
    );
    servers.push(server!);
    const resp = await requestContextPack(resolveSocketPath(dataDir), { secret }, { timeoutMs: 5000 }) as ContextPackResponse;
    expect({ ok: resp.ok, text: resp.block?.text, degradedReason: resp.degradedReason }).toEqual({ ok: true, text: 'ASSEMBLED-PACK', degradedReason: 'server_budget' });
  }, 10_000);

  test('handler throw → ok:false error, connection survives', async () => {
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    const secret = ensureIpcSecret(dataDir);
    const server = await startResolveIpcServer(
      resolveSocketPath(dataDir),
      { resolve: async () => null, context_pack: async () => { throw new Error('boom-pack'); } },
      { secret },
    );
    servers.push(server!);
    const res = await requestContextPack(resolveSocketPath(dataDir), { secret });
    const resp = res as ContextPackResponse;
    expect(resp.ok).toBe(false);
    expect(resp.error).toContain('boom-pack');
  });

  test('oversized window is trimmed oldest-first below the 256KB cap [G11]', async () => {
    const dataDir = join(tmp, 'data');
    let received: WindowTurn[] | undefined;
    await startPackServer({ dataDir, blockText: 'OK', onRequest: (r) => { received = r.window; } });
    const secret = ensureIpcSecret(dataDir);
    const turns: WindowTurn[] = [];
    for (let i = 0; i < 600; i++) {
      turns.push({ role: 'user', text: `turn-${i} ${'x'.repeat(1000)}` });
    }
    const res = await requestContextPack(
      resolveSocketPath(dataDir),
      { secret, window: turns },
      { timeoutMs: 5000 },
    );
    const resp = res as ContextPackResponse;
    expect(resp.ok).toBe(true);
    expect(received!.length).toBeGreaterThan(0);
    expect(received!.length).toBeLessThan(600);
    // Oldest-first trim: the NEWEST turn always survives.
    expect(received![received!.length - 1].text.startsWith('turn-599 ')).toBe(true);
    expect(received![0].text.startsWith('turn-0 ')).toBe(false);
  });

  test('request that cannot fit even after trimming → IPC_UNAVAILABLE, never a throw [G11]', async () => {
    const dataDir = join(tmp, 'data');
    let handlerHit = false;
    await startPackServer({ dataDir, blockText: 'OK', onRequest: () => { handlerHit = true; } });
    const secret = ensureIpcSecret(dataDir);
    // The clamp loop only evicts window turns; a giant non-window field
    // (entities) can never fit under the message cap, so the client bails
    // to IPC_UNAVAILABLE without ever touching the socket.
    const entities = Array.from({ length: 300 }, (_, i) => `e${i}-${'y'.repeat(1000)}`);
    const res = await requestContextPack(resolveSocketPath(dataDir), {
      secret,
      entities,
      window: [{ role: 'user', text: 'small' }],
    });
    expect(res).toBe(IPC_UNAVAILABLE);
    expect(handlerHit).toBe(false);
  });

  test('server with a context_pack handler but NO configured secret → unauthorized (fail closed)', async () => {
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    const server = await startResolveIpcServer(
      resolveSocketPath(dataDir),
      { resolve: async () => null, context_pack: async () => ({ text: 'X', pointers: [], factsCount: 0 }) },
      {}, // no opts.secret — no configured secret means NO service, not open service
    );
    servers.push(server!);
    const res = await requestContextPack(resolveSocketPath(dataDir), { secret: 'anything' });
    const resp = res as ContextPackResponse;
    expect(resp.ok).toBe(false);
    expect(resp.error).toBe('unauthorized');
  });

  test('partial pack propagates: block text AND top-level degradedReason survive the wire', async () => {
    // eng 4A: an assembler deadline overrun returns a PARTIAL pack, never an
    // empty hard failure — the server spreads block.degradedReason to the top.
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    const secret = ensureIpcSecret(dataDir);
    const server = await startResolveIpcServer(
      resolveSocketPath(dataDir),
      {
        resolve: async () => null,
        context_pack: async () => ({ text: 'PARTIAL', pointers: [], factsCount: 0, degradedReason: 'deadline' }),
      },
      { secret },
    );
    servers.push(server!);
    const res = await requestContextPack(resolveSocketPath(dataDir), { secret });
    const resp = res as ContextPackResponse;
    expect(resp.ok).toBe(true);
    expect(resp.block?.text).toBe('PARTIAL');
    expect(resp.degradedReason).toBe('deadline');
  });
});

// ── compact (PreCompact banking) ────────────────────────────────────────────

describe('hook compact', () => {
  test('banks the window: bankOnly=true + non-empty window + sessionId reach the server', async () => {
    const dataDir = join(tmp, 'data');
    let seen: ContextPackRequest | undefined;
    await startPackServer({ dataDir, blockText: '', onRequest: (r) => { seen = r; } });
    writePgliteConfig(dataDir);
    const tr = join(tmp, 'tr');
    mkdirSync(tr, { recursive: true });
    const transcript = join(tr, 'sess.jsonl');
    copyFileSync(FIXTURE, transcript);

    const out = collectStdout();
    const code = await runHook(['compact'], {
      ...out.io,
      stdin: JSON.stringify({ transcript_path: transcript, session_id: 'sess-c1' }),
      transcriptRoot: tr,
    });
    expect(code).toBe(0);
    expect(out.get()).toBe(''); // PreCompact emits nothing
    expect(seen?.bankOnly).toBe(true);
    expect(seen?.sessionId).toBe('sess-c1');
    expect((seen?.window?.length ?? 0)).toBeGreaterThan(0);
    expect(seen?.trigger).toBe('compact-bank');
    const hb = (await readHeartbeatTail(1))[0];
    expect(hb?.event).toBe('compact');
    expect(hb?.outcome).toBe('ok');
  });

  test('fail-open without config: exit 0, degraded heartbeat, no stdout', async () => {
    const tr = join(tmp, 'tr');
    mkdirSync(tr, { recursive: true });
    const transcript = join(tr, 'sess.jsonl');
    copyFileSync(FIXTURE, transcript);
    const out = collectStdout();
    const code = await runHook(['compact'], {
      ...out.io,
      stdin: JSON.stringify({ transcript_path: transcript, session_id: 's' }),
      transcriptRoot: tr,
    });
    expect(code).toBe(0);
    expect(out.get()).toBe('');
    const hb = (await readHeartbeatTail(1))[0];
    expect(hb?.event).toBe('compact');
    expect(hb?.outcome).toBe('degraded');
    expect(hb?.reason).toBe('no_pglite_path');
  });

  test('GBRAIN_HOOKS=0 short-circuits compact: exit 0, no output, no heartbeat', async () => {
    process.env.GBRAIN_HOOKS = '0';
    const out = collectStdout();
    expect(await runHook(['compact'], { ...out.io, stdin: '{}' })).toBe(0);
    expect(out.get()).toBe('');
    expect((await readHeartbeatTail(1)).length).toBe(0);
  });

  test('config present but no IPC secret → degraded no_serve', async () => {
    const dataDir = join(tmp, 'data-nosecret');
    mkdirSync(dataDir, { recursive: true }); // no ensureIpcSecret call
    writePgliteConfig(dataDir);
    const tr = join(tmp, 'tr');
    mkdirSync(tr, { recursive: true });
    const transcript = join(tr, 'sess.jsonl');
    copyFileSync(FIXTURE, transcript);
    const out = collectStdout();
    expect(await runHook(['compact'], {
      ...out.io,
      stdin: JSON.stringify({ transcript_path: transcript, session_id: 's' }),
      transcriptRoot: tr,
    })).toBe(0);
    const hb = (await readHeartbeatTail(1))[0];
    expect(hb?.outcome).toBe('degraded');
    expect(hb?.reason).toBe('no_serve');
  });

  test('stdin without session_id → reason no_session, exit 0', async () => {
    const dataDir = join(tmp, 'data');
    await startPackServer({ dataDir, blockText: '' });
    writePgliteConfig(dataDir);
    const tr = join(tmp, 'tr');
    mkdirSync(tr, { recursive: true });
    const transcript = join(tr, 'sess.jsonl');
    copyFileSync(FIXTURE, transcript);
    const out = collectStdout();
    expect(await runHook(['compact'], {
      ...out.io,
      stdin: JSON.stringify({ transcript_path: transcript }),
      transcriptRoot: tr,
    })).toBe(0);
    const hb = (await readHeartbeatTail(1))[0];
    expect(hb?.reason).toBe('no_session');
  });

  test('Postgres engine with a leftover database_path never probes the socket (v0.45.7 symmetry)', async () => {
    // Same engine gate as the session-start pack arm: a live serve behind the
    // leftover path must NOT be reached — there is no PGLite brain here.
    const dataDir = join(tmp, 'data');
    let handlerHit = false;
    await startPackServer({ dataDir, blockText: '', onRequest: () => { handlerHit = true; } });
    writePostgresConfigWithLeftoverPath(dataDir);
    const tr = join(tmp, 'tr');
    mkdirSync(tr, { recursive: true });
    const transcript = join(tr, 'sess.jsonl');
    copyFileSync(FIXTURE, transcript);
    const out = collectStdout();
    const code = await runHook(['compact'], {
      ...out.io,
      stdin: JSON.stringify({ transcript_path: transcript, session_id: 's' }),
      transcriptRoot: tr,
    });
    expect(code).toBe(0);
    expect(out.get()).toBe('');
    expect(handlerHit).toBe(false);
    const hb = (await readHeartbeatTail(1))[0];
    expect(hb?.outcome).toBe('degraded');
    expect(hb?.reason).toBe('no_pglite_path');
  });

  test('unconfined transcript path aborts (S3#8), never best-effort', async () => {
    const dataDir = join(tmp, 'data');
    await startPackServer({ dataDir, blockText: '' });
    writePgliteConfig(dataDir);
    const out = collectStdout();
    const code = await runHook(['compact'], {
      ...out.io,
      stdin: JSON.stringify({ transcript_path: '/etc/passwd', session_id: 's' }),
      transcriptRoot: join(tmp, 'tr'),
    });
    expect(code).toBe(0);
    const hb = (await readHeartbeatTail(1))[0];
    expect(hb?.outcome).toBe('degraded');
    expect(String(hb?.reason)).toStartWith('transcript_');
  });
});

// ── session-start pack arm ──────────────────────────────────────────────────

describe('hook session-start pack arm', () => {
  test('appends the pack block after the digest when serve is up', async () => {
    const dataDir = join(tmp, 'data');
    await startPackServer({ dataDir, blockText: 'BRAIN-PACK-BLOCK' });
    writePgliteConfig(dataDir);
    const out = collectStdout();
    const code = await runHook(['session-start'], {
      ...out.io,
      cwd: tmp,
      stdin: JSON.stringify({ session_id: 'sess-s1', source: 'compact' }),
    });
    expect(code).toBe(0);
    expect(out.get()).toContain('BRAIN-PACK-BLOCK');
  });

  test('fail-open when no serve: exit 0, no pack, no crash', async () => {
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    ensureIpcSecret(dataDir); // secret exists but no server listening
    writePgliteConfig(dataDir);
    const out = collectStdout();
    const code = await runHook(['session-start'], {
      ...out.io,
      cwd: tmp,
      stdin: JSON.stringify({ session_id: 'sess-s2', source: 'startup' }),
    });
    expect(code).toBe(0);
    expect(out.get()).not.toContain('BRAIN-PACK-BLOCK');
  });

  test('Postgres engine with a leftover database_path: digest-only stdout, no pack attempt (v0.45.7 symmetry)', async () => {
    const dataDir = join(tmp, 'data');
    let handlerHit = false;
    await startPackServer({ dataDir, blockText: 'BRAIN-PACK-BLOCK', onRequest: () => { handlerHit = true; } });
    writePostgresConfigWithLeftoverPath(dataDir);
    writeFileSync(join(tmp, 'MEMORY.md'), '## Standing rules\n- always ship tests\n');
    const out = collectStdout();
    const code = await runHook(['session-start'], {
      ...out.io,
      cwd: tmp,
      stdin: JSON.stringify({ session_id: 'sess-pg', source: 'startup' }),
    });
    expect(code).toBe(0);
    expect(out.get()).toContain('From MEMORY.md');
    expect(out.get()).not.toContain('BRAIN-PACK-BLOCK');
    expect(handlerHit).toBe(false);
  });

  test('no GBRAIN_SOURCE: the .gbrain-source walk from the payload cwd sets sourceId (#5941, PR #6409)', async () => {
    const dataDir = join(tmp, 'data');
    let seen: ContextPackRequest | undefined;
    await startPackServer({ dataDir, blockText: null, onRequest: (r) => { seen = r; } });
    writePgliteConfig(dataDir);
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    writeFileSync(join(repo, '.gbrain-source'), 'wiki\n');
    const out = collectStdout();
    await runHook(['session-start', '--harness', 'codex'], {
      ...out.io,
      stdin: JSON.stringify({ session_id: 'sess-src', source: 'startup', cwd: join(repo, 'sub') }),
    });
    expect(seen?.sourceId).toBe('wiki');
  });

  test('a dotfile source the bound serve does not serve: no pack, heartbeat reason source_mismatch (#5941)', async () => {
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    const server = await startResolveIpcServer(resolveSocketPath(dataDir), {
      resolve: async () => null,
      context_pack: async () => ({ text: 'OTHER-SOURCE-PACK', pointers: [], factsCount: 0, mode: 'pack' as const }),
    }, { secret: ensureIpcSecret(dataDir), boundSourceId: 'other-source' });
    servers.push(server!);
    writePgliteConfig(dataDir);
    const repo = join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, '.gbrain-source'), 'wiki\n');
    const out = collectStdout();
    await runHook(['session-start', '--harness', 'codex'], { ...out.io, stdin: JSON.stringify({ session_id: 'sess-mm', source: 'startup', cwd: repo }) });
    expect(out.get()).not.toContain('OTHER-SOURCE-PACK');
    const { readHeartbeatTail } = await import('../src/core/context/hook-heartbeat.ts');
    expect((await readHeartbeatTail(1))[0]?.reason).toBe('source_mismatch');
  });

  test('trigger carries the SessionStart source discriminator', async () => {
    const dataDir = join(tmp, 'data');
    let seen: ContextPackRequest | undefined;
    await startPackServer({ dataDir, blockText: null, onRequest: (r) => { seen = r; } });
    writePgliteConfig(dataDir);
    const out = collectStdout();
    await runHook(['session-start'], {
      ...out.io,
      cwd: tmp,
      stdin: JSON.stringify({ session_id: 'sess-s3', source: 'compact' }),
    });
    expect(seen?.trigger).toBe('session-start:compact');
    expect(seen?.sessionId).toBe('sess-s3');
  });
});

// ── documented harness payload shapes ───────────────────────────────────────

describe('documented hook payload shapes (extra fields tolerated)', () => {
  test('full PreCompact payload banks identically to the minimal shape', async () => {
    const dataDir = join(tmp, 'data');
    let seen: ContextPackRequest | undefined;
    await startPackServer({ dataDir, blockText: '', onRequest: (r) => { seen = r; } });
    writePgliteConfig(dataDir);
    const tr = join(tmp, 'tr');
    mkdirSync(tr, { recursive: true });
    const transcript = join(tr, 'sess.jsonl');
    copyFileSync(FIXTURE, transcript);
    const out = collectStdout();
    const code = await runHook(['compact'], {
      ...out.io,
      stdin: JSON.stringify({
        session_id: 'sess-full',
        transcript_path: transcript,
        cwd: tmp,
        hook_event_name: 'PreCompact',
        trigger: 'auto',
        custom_instructions: '',
      }),
      transcriptRoot: tr,
    });
    expect(code).toBe(0);
    expect(out.get()).toBe(''); // PreCompact emits nothing
    expect(seen?.bankOnly).toBe(true);
    expect(seen?.sessionId).toBe('sess-full');
    expect((seen?.window?.length ?? 0)).toBeGreaterThan(0);
    const hb = (await readHeartbeatTail(1))[0];
    expect(hb?.event).toBe('compact');
    expect(hb?.outcome).toBe('ok');
  });

  test('full SessionStart payload packs identically to the minimal shape', async () => {
    const dataDir = join(tmp, 'data');
    let seen: ContextPackRequest | undefined;
    await startPackServer({ dataDir, blockText: 'BRAIN-PACK-BLOCK', onRequest: (r) => { seen = r; } });
    writePgliteConfig(dataDir);
    const out = collectStdout();
    // No io.cwd — the documented payload's cwd field carries the workspace.
    const code = await runHook(['session-start'], {
      ...out.io,
      stdin: JSON.stringify({
        session_id: 'sess-full-ss',
        transcript_path: join(tmp, 'unused.jsonl'),
        cwd: tmp,
        hook_event_name: 'SessionStart',
        source: 'compact',
      }),
    });
    expect(code).toBe(0);
    expect(out.get()).toContain('BRAIN-PACK-BLOCK');
    expect(seen?.trigger).toBe('session-start:compact');
    expect(seen?.sessionId).toBe('sess-full-ss');
  });
});

// ── the owner's own session ─────────────────────────────────────────────────

describe("the hook's own-session claim", () => {
  const shell = { pid: 10, args: ['/bin/zsh'], terminal: true };

  test('both blocks are asked for as the owner\'s own session only when the owner types in it', async () => {
    const dataDir = join(tmp, 'data');
    writePgliteConfig(dataDir);
    mkdirSync(dataDir, { recursive: true });
    const secret = ensureIpcSecret(dataDir);
    type Claim = { member?: string } | 'unsure' | undefined;
    const asked: Array<[string, Claim]> = [];
    const claimed = (req: { ownSession?: { member?: string }; ownSessionUnsure?: boolean }): Claim => (req.ownSessionUnsure ? 'unsure' : req.ownSession);
    servers.push((await startResolveIpcServer(resolveSocketPath(dataDir), {
      resolve: async () => null,
      context_pack: async (req) => { asked.push(['pack', claimed(req)]); return { text: 'P', pointers: [], factsCount: 0, mode: 'pack' as const }; },
      turn_context: async (req) => { asked.push(['turn', claimed(req)]); return { text: 'T', pointers: [], volunteered: [], facts: [] } as never; },
    }, { secret }))!);
    const typed = [{ pid: 20, args: ['claude'], terminal: true }, shell];
    const codex = [{ pid: 20, args: ['codex'], terminal: true }, shell];
    const entry = (member?: string) => ({ command: 'gbrain', args: ['serve', ...(member ? ['--stdio-member', member] : [])] });
    type Entry = ReturnType<typeof entry>;
    const claude = (user: Entry[], project: Entry[] = []) => {
      const servers = (list: Entry[]) => ({ mcpServers: Object.fromEntries(list.map((e, i) => [`${e.command}${i}`, e])) });
      writeFileSync(join(tmp, '.claude.json'), JSON.stringify({ ...servers(user), projects: { [tmp]: servers(project) } }));
    };
    const toml = (member: string) => writeFileSync(join(tmp, 'config.toml'), `[mcp_servers.gbrain]\ncommand = "gbrain"\nargs = ["serve", "--stdio-member", "${member}"]\n`);
    await withEnv({ CLAUDE_CONFIG_DIR: tmp, CODEX_HOME: tmp }, async () => {
      for (const [why, setup, harness, ancestry, claim] of [
        ['typed, no connection named', () => undefined, 'claude-code', typed, {}],
        ['typed, bound to nobody', () => claude([entry()]), 'claude-code', typed, {}],
        ['typed, bound to the owner', () => claude([entry('owner-example')]), 'claude-code', typed, { member: 'owner-example' }],
        ['typed, bound to another member', () => toml('bob-example'), 'codex', codex, { member: 'bob-example' }],
        ['a project connection binds another member', () => claude([entry('owner-example')], [entry('bob-example')]), 'claude-code', typed, 'unsure'],
        ['a project connection is bound to nobody', () => claude([entry('owner-example')], [entry()]), 'claude-code', typed, 'unsure'],
        ['the same binding twice, beside a server that is not gbrain', () => claude([entry('owner-example'), { command: 'other', args: ['serve'] }], [entry('owner-example')]), 'claude-code', typed, { member: 'owner-example' }],
        ['a binding that names nobody readable', () => claude([entry('Not An Id')]), 'claude-code', typed, 'unsure'],
        ['a read-only connection', () => claude([{ command: 'gbrain', args: ['serve', '--access', 'read-only'] }]), 'claude-code', typed, 'unsure'],
        ['the owner\'s read-only connection', () => claude([{ command: 'gbrain', args: ['serve', '--stdio-member', 'owner-example', '--access=read-only'] }]), 'claude-code', typed, 'unsure'],
        ['the config cannot be read', () => writeFileSync(join(tmp, '.claude.json'), '{'), 'claude-code', typed, 'unsure'],
        ['another harness', () => claude([]), 'opencode', typed, undefined],
        ['headless', () => undefined, 'claude-code', [{ pid: 20, args: ['claude', '-p', 'brief'], terminal: true }], undefined],
        ['under OpenClaw', () => undefined, 'claude-code', [...typed, { pid: 5, args: ['openclaw', 'gateway'] }], undefined],
      ] as Array<[string, () => void, string, unknown, Claim]>) {
        setup();
        asked.length = 0;
        const io = { write: () => undefined, env: { CLAUDE_CODE_ENTRYPOINT: 'cli' }, processAncestry: () => ancestry as never, turnRule: null };
        const stdin = JSON.stringify({ session_id: `own-${harness}`, cwd: tmp, source: 'startup', prompt: 'who is dana example?' });
        expect(await runHook(['session-start', '--harness', harness], { ...io, stdin })).toBe(0);
        expect(await runHook(['user-prompt', '--harness', harness], { ...io, stdin })).toBe(0);
        expect({ why, asked }).toEqual({ why, asked: [['pack', claim], ['turn', claim]] });
      }
    });
  }, 30_000);

  test('a session in a subfolder sees the binding of the project above it, for Claude Code and Codex', async () => {
    const project = join(tmp, 'repo');
    const sub = join(project, 'packages', 'x');
    const other = join(tmp, 'elsewhere');
    for (const dir of [sub, other, join(project, '.codex')]) mkdirSync(dir, { recursive: true });
    const bound = (member: string) => ({ command: 'gbrain', args: ['serve', '--stdio-member', member] });
    const toml = (path: string, member: string) => writeFileSync(path, `[mcp_servers.gbrain]\ncommand = "gbrain"\nargs = ["serve", "--stdio-member", "${member}"]\n`);
    const claim = (harness: string, cwd: string, env: Record<string, string> = {}) => ownSessionClaim({
      harness, env: { CLAUDE_CODE_ENTRYPOINT: 'cli', ...env }, processAncestry: () => [{ pid: 20, args: [harness === 'codex' ? 'codex' : 'claude'], terminal: true }, shell],
    }, cwd);
    await withEnv({ CLAUDE_CONFIG_DIR: tmp, CODEX_HOME: tmp }, async () => {
      writeFileSync(join(tmp, '.claude.json'), JSON.stringify({ mcpServers: { gbrain: bound('owner-example') } }));
      toml(join(tmp, 'config.toml'), 'owner-example');
      for (const harness of ['claude-code', 'codex']) expect(await claim(harness, sub)).toEqual({ ownSession: { member: 'owner-example' } });
      writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { gbrain: bound('bob-example') } }));
      toml(join(project, '.codex', 'config.toml'), 'bob-example');
      for (const harness of ['claude-code', 'codex']) {
        expect(await claim(harness, sub)).toEqual({ ownSessionUnsure: true });
        expect(await claim(harness, other)).toEqual({ ownSession: { member: 'owner-example' } });
      }
      expect(await claim('claude-code', other, { CLAUDE_PROJECT_DIR: project })).toEqual({ ownSessionUnsure: true });
      rmSync(join(project, '.mcp.json'));
      writeFileSync(join(tmp, '.claude.json'), JSON.stringify({ mcpServers: { gbrain: bound('owner-example') }, projects: { [project]: { mcpServers: { gbrain: bound('bob-example') } } } }));
      expect(await claim('claude-code', sub)).toEqual({ ownSessionUnsure: true });
      const worktree = join(tmp, 'repo-wt');
      const bare = join(tmp, '.bare');
      mkdirSync(join(worktree, 'src'), { recursive: true });
      for (const [at, stored, link] of [[join(project, '.git'), project, join(project, '.git')], [join(project, '.git'), project, '../repo/.git'], [bare, bare, bare]] as const) {
        mkdirSync(join(at, 'worktrees', 'repo-wt'), { recursive: true });
        writeFileSync(join(at, 'worktrees', 'repo-wt', 'commondir'), '../..\n');
        writeFileSync(join(worktree, '.git'), `gitdir: ${link}/worktrees/repo-wt\n`);
        writeFileSync(join(tmp, '.claude.json'), JSON.stringify({ mcpServers: { gbrain: bound('owner-example') }, projects: { [stored]: { mcpServers: { gbrain: bound('bob-example') } } } }));
        expect(await claim('claude-code', join(worktree, 'src'))).toEqual({ ownSessionUnsure: true });
      }
    });
  });

  test('a gbrain connection that does not say whose it is makes no claim; the hosted service is another brain', async () => {
    const owner = { command: 'gbrain', args: ['serve', '--stdio-member', 'owner-example'] };
    const claim = async (user: Record<string, unknown>, project: Record<string, unknown> = {}) => {
      writeFileSync(join(tmp, '.claude.json'), JSON.stringify({ mcpServers: user, projects: { [tmp]: { mcpServers: project } } }));
      return ownSessionClaim({ harness: 'claude-code', env: { CLAUDE_CODE_ENTRYPOINT: 'cli' }, processAncestry: () => [{ pid: 20, args: ['claude'], terminal: true }, shell] }, tmp);
    };
    await withEnv({ CLAUDE_CONFIG_DIR: tmp }, async () => {
      const http = { type: 'http', url: 'http://127.0.0.1:3131/mcp', headers: { Authorization: 'Bearer example' } };
      expect(await claim({ gbrain: http })).toEqual({}); // the prompt hook asks that server
      expect(await claim({ gbrain: owner }, { gbrain: http })).toEqual({ ownSessionUnsure: true });
      expect(await claim({ memory: owner }, { memory: http })).toEqual({ ownSessionUnsure: true });
      expect(await claim({ brain: { command: 'bash', args: ['-lc', 'gbrain serve --stdio-member bob-example'] } })).toEqual({ ownSessionUnsure: true });
      expect(await claim({ gbrain: owner, hosted: { type: 'http', url: 'https://gbrain.io/mcp' }, github: { type: 'http', url: 'https://mcp.example.com' }, files: { command: 'npx', args: ['files-server', '/home/a/gbrain'] } })).toEqual({ ownSession: { member: 'owner-example' } });
      expect(await claim({ gbrain: owner, hosted: { type: 'http', url: 'https://gbrain.io.example.com/mcp' } })).toEqual({ ownSessionUnsure: true });
      expect(await claim({ gbrain: owner }, { gbrain: { type: 'http', url: 'https://gbrain.io/mcp' } })).toEqual({ ownSessionUnsure: true });
      expect(await claim({ gbrain: { type: 'http', url: 'https://gbrain.io/mcp' } })).toEqual({ ownSession: {} });
    });
  });
});

// ── compact_boundary transcript signal ──────────────────────────────────────

describe('compact_boundary surfacing', () => {
  test('parseTranscript counts compact boundaries without turning them into turns', () => {
    const p = join(tmp, 'cb.jsonl');
    writeFileSync(
      p,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
        JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'after compaction' } }),
      ].join('\n') + '\n',
    );
    const parsed = parseTranscript(p);
    expect(parsed.compactBoundaries).toBe(1);
    expect(parsed.turns.length).toBe(2);
  });

  test('counts the shared fixture’s known boundary (and still yields turns)', () => {
    // The conversation-formats fixture deliberately carries ONE
    // compact_boundary line (it exercises entryToTurn's skip path).
    const parsed = parseTranscript(FIXTURE);
    expect(parsed.compactBoundaries).toBe(1);
    expect(parsed.turns.length).toBeGreaterThan(0);
  });
});
