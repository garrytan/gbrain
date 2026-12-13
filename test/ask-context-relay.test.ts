import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';
import {
  ASK_CONTEXT_PROTOCOL,
  DEFAULT_MAX_WIRE_CHARS,
  MAX_EXCERPT_TEXT_UTF8_BYTES,
  buildAnswerEnvelope,
  buildAskEnvelope,
  computeAskDigest,
  computeWireRequestId,
  createAskContextLookup,
  createAskContextResponder,
  lookupFromApprovedIndex,
  parseWireEnvelope,
  reduceAnswerMessages,
  serializeWireEnvelope,
  sha256Hex,
  validateLookupRequest,
  verifyExcerptEntry,
} from '../packages/ask-context-relay/index.mjs';
import type {
  ExcerptEntry,
  LaneMode,
  LookupRequest,
  LookupResult,
  LookupSuccess,
  RelayCallOptions,
  RelayHistoryArgs,
  RelayHistoryMessage,
  RelayHistoryResult,
  RelaySendArgs,
  RelaySendResult,
  TrustedRelayTransport,
} from '../packages/ask-context-relay/index.mjs';

const REPO_ROOT = resolve(import.meta.dir, '..');
const PKG_DIR = join(REPO_ROOT, 'packages', 'ask-context-relay');

function parseSemverParts(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareNode24Preferred(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa && !pb) return b.localeCompare(a);
  if (!pa) return 1;
  if (!pb) return -1;
  const a24 = pa[0] === 24 ? 1 : 0;
  const b24 = pb[0] === 24 ? 1 : 0;
  if (a24 !== b24) return b24 - a24;
  if (pa[0] !== pb[0]) return pb[0] - pa[0];
  if (pa[1] !== pb[1]) return pb[1] - pa[1];
  return pb[2] - pa[2];
}

function resolveVerifiedNode24(): string {
  const isWin = process.platform === 'win32';
  const exe = isWin ? 'node.exe' : 'node';
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (p: string) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    candidates.push(p);
  };

  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir) addCandidate(join(dir, exe));
  }

  const toolCacheRoots = [
    process.env.RUNNER_TOOL_CACHE,
    process.env.AGENT_TOOLSDIRECTORY,
    '/opt/hostedtoolcache',
    '/Users/runner/hostedtoolcache',
  ].filter((d): d is string => Boolean(d));
  const archCandidates = [...new Set([process.arch, 'x64', 'arm64'])];
  for (const root of toolCacheRoots) {
    const nodeRoot = join(root, 'node');
    if (!existsSync(nodeRoot)) continue;
    let versions: string[];
    try {
      versions = readdirSync(nodeRoot).sort(compareNode24Preferred);
    } catch {
      continue;
    }
    for (const ver of versions) {
      const parsed = parseSemverParts(ver);
      if (!parsed || parsed[0] < 24) continue;
      for (const arch of archCandidates) {
        addCandidate(isWin ? join(nodeRoot, ver, arch, exe) : join(nodeRoot, ver, arch, 'bin', exe));
      }
    }
  }

  const home = process.env.HOME ?? '';
  const nvmRoots = [process.env.NVM_DIR, '/usr/local/share/nvm', home ? join(home, '.nvm') : ''].filter(
    (d): d is string => Boolean(d),
  );
  for (const nvmDir of nvmRoots) {
    const versionsDir = join(nvmDir, 'versions', 'node');
    if (!existsSync(versionsDir)) continue;
    try {
      for (const ver of readdirSync(versionsDir).sort(compareNode24Preferred)) {
        const parsed = parseSemverParts(ver);
        if (parsed && parsed[0] >= 24) addCandidate(join(versionsDir, ver, 'bin', exe));
      }
    } catch {
      // unreadable dir
    }
  }
  if (home) {
    const miseDir = join(home, '.local', 'share', 'mise', 'installs', 'node');
    if (existsSync(miseDir)) {
      try {
        for (const ver of readdirSync(miseDir).sort(compareNode24Preferred)) {
          const parsed = parseSemverParts(ver);
          if (parsed && parsed[0] >= 24) addCandidate(join(miseDir, ver, 'bin', exe));
        }
      } catch {
        // unreadable dir
      }
    }
  }

  const checked: string[] = [];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    checked.push(candidate);
    const probe = spawnSync(candidate, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (probe.status !== 0) continue;
    const major = Number(probe.stdout.trim().split('.')[0]);
    if (Number.isInteger(major) && major >= 24) return candidate;
  }

  throw new Error(
    `No verified Node >=24 binary found on PATH or pre-installed toolcache/nvm roots (probed ${checked.length} candidate(s): ${checked.join(', ') || 'none'})`,
  );
}
const CONTRACT_FIXTURE_PATH = join(REPO_ROOT, 'test', 'fixtures', 'ask-context-relay-contract.json');
const CONTRACT_FIXTURE = JSON.parse(readFileSync(CONTRACT_FIXTURE_PATH, 'utf8'));

interface StoredMessage {
  id: string;
  from: string | null;
  to: string;
  text: string;
  lane?: string;
  thread_id: string | null;
  created_at: string | null;
  visibleAfterPoll?: number;
}

interface FakeBusOptions {
  maxReturned?: number;
  maxLaneScanned?: number;
  boxPeer?: string;
  keyHttpPeers?: ReadonlySet<string>;
  omitMetadata?: boolean;
  onSend?: (sender: string, args: RelaySendArgs, opts?: RelayCallOptions) => Promise<RelaySendResult | void>;
  onHistory?: (caller: string, args: RelayHistoryArgs, opts?: RelayCallOptions) => Promise<RelayHistoryResult | void>;
}

function createFakeRelayBus(opts: FakeBusOptions = {}) {
  const maxReturned = opts.maxReturned ?? 100;
  const maxLaneScanned = opts.maxLaneScanned ?? 1000;
  const messages: StoredMessage[] = [];
  let seq = 0;
  let pollCounter = 0;
  const sends: Array<{ sender: string; args: RelaySendArgs }> = [];
  const historyReads: Array<{ caller: string; args: RelayHistoryArgs }> = [];

  function pushRaw(msg: Omit<StoredMessage, 'id'> & { id?: string }): StoredMessage {
    seq += 1;
    const stored: StoredMessage = {
      id: msg.id ?? String(seq),
      from: msg.from,
      to: msg.to,
      text: msg.text,
      ...(msg.lane !== undefined ? { lane: msg.lane } : {}),
      thread_id: msg.thread_id,
      created_at: msg.created_at,
      ...(msg.visibleAfterPoll !== undefined ? { visibleAfterPoll: msg.visibleAfterPoll } : {}),
    };
    messages.push(stored);
    return stored;
  }

  function transportFor(peerName: string): TrustedRelayTransport {
    const isBox = opts.boxPeer === peerName;
    const isKeyHttp = opts.keyHttpPeers?.has(peerName) ?? false;

    return {
      async relaySend(args: RelaySendArgs, callOpts?: RelayCallOptions): Promise<RelaySendResult> {
        sends.push({ sender: peerName, args: { ...args } });
        if (opts.onSend) {
          const override = await opts.onSend(peerName, args, callOpts);
          if (override !== undefined) return override;
        }
        if (callOpts?.signal?.aborted) {
          throw new Error('aborted');
        }
        const stored = pushRaw({
          from: peerName,
          to: args.to,
          text: args.text,
          ...(!isBox && args.lane !== undefined ? { lane: args.lane } : {}),
          thread_id: null,
          created_at: opts.omitMetadata ? null : new Date(1797100000000 + seq * 1000).toISOString(),
        });
        return {
          message_id: opts.omitMetadata ? '' : stored.id,
          to: args.to,
          conversation_id: opts.omitMetadata ? null : 'dm-synthetic-1',
        };
      },

      async relayHistory(args: RelayHistoryArgs, callOpts?: RelayCallOptions): Promise<RelayHistoryResult> {
        pollCounter += 1;
        historyReads.push({ caller: peerName, args: { ...args } });
        if (opts.onHistory) {
          const override = await opts.onHistory(peerName, args, callOpts);
          if (override !== undefined) return override;
        }
        if (callOpts?.signal?.aborted) {
          throw new Error('aborted');
        }
        const limit = Math.max(1, Math.min(maxReturned, args.limit ?? 30));
        const conv = messages.filter(
          (m) =>
            (m.visibleAfterPoll === undefined || pollCounter >= m.visibleAfterPoll) &&
            ((m.from === peerName && m.to === args.with) ||
              (m.from === args.with && m.to === peerName) ||
              (m.from === null && m.to === peerName) ||
              (m.from !== null && m.from !== peerName && m.from !== args.with && m.to === peerName)),
        );
        const effectiveLane = isBox ? undefined : args.lane;
        const scanned = effectiveLane
          ? conv.slice(-maxLaneScanned).filter((m) => m.lane === effectiveLane)
          : conv.slice(-maxReturned);
        const sliced = scanned.slice(-limit);
        // Mirror relay_history ascending id-length + lexicographic order
        const sorted = [...sliced].sort((a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id));
        const outMessages: RelayHistoryMessage[] = sorted.map((m) => ({
          id: m.id,
          from: m.from,
          text: m.text,
          thread_id: m.thread_id,
          created_at: m.created_at,
          ...(m.lane !== undefined ? { lane: m.lane } : {}),
        }));
        return {
          with: args.with,
          ...(effectiveLane !== undefined ? { lane: effectiveLane } : {}),
          messages: outMessages,
        };
      },

      async relayInbox(_callOpts?: RelayCallOptions): Promise<unknown> {
        if (isKeyHttp) {
          const err = Object.assign(new Error('invalid_input: relay_inbox unavailable on key-http'), {
            status: 400,
            error: 'invalid_input',
          });
          throw err;
        }
        return { unread_dms: [] };
      },
    };
  }

  return { messages, sends, historyReads, pushRaw, transportFor };
}

function isLookupSuccess(res: LookupResult): res is LookupSuccess {
  return typeof res === 'object' && res !== null && !('status' in res);
}

function assertExactSixFieldSuccess(res: LookupResult, expected: LookupSuccess): void {
  expect(isLookupSuccess(res)).toBe(true);
  if (!isLookupSuccess(res)) return;
  expect(Object.keys(res).sort()).toEqual(['job', 'revision', 'scope', 'source', 'targetRevision', 'text']);
  expect(res).toEqual(expected);
  expect(res.revision).toBe(sha256Hex(res.text));
  expect(res.targetRevision).not.toBe(res.revision);
  expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThanOrEqual(MAX_EXCERPT_TEXT_UTF8_BYTES);
}

function makeControlledPromise<T>() {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

describe('ask-context-relay offline verification suite', () => {
  let tripwire: Tripwire;

  beforeEach(() => {
    tripwire = installTripwire();
  });

  afterEach(() => {
    expect(tripwire.events).toEqual([]);
    expect(tripwire.egress).toEqual([]);
    tripwire.dispose();
  });

  describe('1. isolated Node 24 ESM private package, closure, types & contract fixture', () => {
    test('npm pack extracts outside repo checkout, resolves by package exports in Node 24, matches index.d.mts, and passes strict checkJs', () => {
      expect(existsSync(join(REPO_ROOT, 'packages/ask-context-relay/package.json'))).toBe(true);
      expect(existsSync(join(REPO_ROOT, 'packages/ask-context-relay/index.d.mts'))).toBe(true);
      const workDir = mkdtempSync(join(tmpdir(), 'ask-ctx-iso-'));
      try {
        const packDir = join(workDir, 'pack');
        const cacheDir = join(workDir, 'npm-cache');
        const isoDir = join(workDir, 'consumer');
        mkdirSync(packDir, { recursive: true });
        mkdirSync(cacheDir, { recursive: true });
        mkdirSync(isoDir, { recursive: true });

        const packRes = spawnSync(
          'npm',
          ['pack', '--json', '--pack-destination', packDir, '--cache', cacheDir],
          { cwd: PKG_DIR, encoding: 'utf8', timeout: 30_000 },
        );
        expect(packRes.status).toBe(0);
        const packMeta = JSON.parse(packRes.stdout);
        expect(Array.isArray(packMeta)).toBe(true);
        const tgzName = packMeta[0].filename as string;
        expect(tgzName).toContain('gbrain-ask-context-relay-internal-');
        const tgzPath = join(packDir, tgzName);

        const pkgInstallDir = join(isoDir, 'node_modules', 'gbrain-ask-context-relay-internal');
        mkdirSync(pkgInstallDir, { recursive: true });
        const untar = spawnSync('tar', ['-xzf', tgzPath, '-C', pkgInstallDir, '--strip-components=1'], {
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect(untar.status).toBe(0);

        const fixtureCopyPath = join(isoDir, 'contract.json');
        cpSync(CONTRACT_FIXTURE_PATH, fixtureCopyPath);
        writeFileSync(join(isoDir, 'package.json'), JSON.stringify({ name: 'iso-consumer', private: true, type: 'module' }));

        const probeScript = [
          "import { readFileSync, readdirSync } from 'node:fs';",
          "import { join } from 'node:path';",
          "import * as mod from 'gbrain-ask-context-relay-internal';",
          "",
          "const tempDir = join(process.cwd(), 'node_modules', 'gbrain-ask-context-relay-internal');",
          "const pkgJson = JSON.parse(readFileSync(join(tempDir, 'package.json'), 'utf8'));",
          "if (pkgJson.private !== true) throw new Error('package must be private');",
          "if (pkgJson.dependencies && Object.keys(pkgJson.dependencies).length > 0) throw new Error('zero dependencies required');",
          "",
          "// 1. Static import closure check on extracted .mjs files",
          "const mjsFiles = readdirSync(tempDir).filter((f) => f.endsWith('.mjs')).sort();",
          "if (mjsFiles.length < 4) throw new Error('expected at least 4 .mjs files');",
          "const importRe = /(?:from\\s+|import\\s*\\(\\s*|require\\s*\\(\\s*)['\"]([^'\"]+)['\"]/g;",
          "for (const file of mjsFiles) {",
          "  const src = readFileSync(join(tempDir, file), 'utf8');",
          "  if (/\\bBun\\b/.test(src) || src.includes('import.meta.dir')) {",
          "    throw new Error('Bun-only runtime usage found in ' + file);",
          "  }",
          "  for (const m of src.matchAll(importRe)) {",
          "    const spec = m[1];",
          "    const allowed = spec === 'node:crypto' || /^\\.\\/[a-z0-9-]+\\.mjs$/.test(spec);",
          "    if (!allowed) throw new Error('forbidden import ' + spec + ' in ' + file);",
          "  }",
          "}",
          "",
          "// 2. Runtime Object.keys vs index.d.mts declared value exports parity",
          "const dts = readFileSync(join(tempDir, 'index.d.mts'), 'utf8');",
          "const declared = new Set();",
          "for (const m of dts.matchAll(/^export\\s+(?:declare\\s+)?(?:const|function)\\s+([A-Za-z0-9_]+)/gm)) {",
          "  declared.add(m[1]);",
          "}",
          "const runtimeKeys = Object.keys(mod).sort();",
          "const declaredKeys = [...declared].sort();",
          "if (JSON.stringify(runtimeKeys) !== JSON.stringify(declaredKeys)) {",
          "  throw new Error('export mismatch: runtime=' + JSON.stringify(runtimeKeys) + ' declared=' + JSON.stringify(declaredKeys));",
          "}",
          "",
          "// 3. Execute shared JSON contract fixture vectors inside isolated Node 24",
          "const fixture = JSON.parse(readFileSync(join(process.cwd(), 'contract.json'), 'utf8'));",
          "const t1 = fixture.vectors.turn1Answered;",
          "if (mod.computeWireRequestId(t1.request) !== t1.wireRequestId) throw new Error('turn1 wireRequestId mismatch');",
          "if (mod.computeAskDigest(t1.request) !== t1.askDigest) throw new Error('turn1 askDigest mismatch');",
          "if (JSON.stringify(mod.buildAskEnvelope(t1.request)) !== JSON.stringify(t1.wireAsk)) throw new Error('turn1 wireAsk mismatch');",
          "const direct1 = mod.lookupFromApprovedIndex(fixture.approvedIndex, t1.request);",
          "if (JSON.stringify(direct1) !== JSON.stringify(t1.expectedLookupResult)) {",
          "  throw new Error('turn1 direct lookup mismatch: ' + JSON.stringify(direct1));",
          "}",
          "const reduced1 = mod.reduceAnswerMessages(",
          "  [{ id: '1', from: fixture.peers.coordinatorPeer, text: JSON.stringify(t1.wireAnswer), thread_id: null, created_at: null }],",
          "  {",
          "    trustedPeer: fixture.peers.coordinatorPeer,",
          "    requestId: t1.wireRequestId,",
          "    job: t1.request.job,",
          "    worker: t1.request.worker,",
          "    targetRevision: t1.request.revision,",
          "    expectedAskDigest: t1.askDigest,",
          "  },",
          ");",
          "if (JSON.stringify(reduced1) !== JSON.stringify(t1.expectedLookupResult)) {",
          "  throw new Error('turn1 reduced lookup mismatch');",
          "}",
          "const proto = fixture.vectors.prototypeKeyIds;",
          "const directProto = mod.lookupFromApprovedIndex(fixture.approvedIndex, proto.request);",
          "if (JSON.stringify(directProto) !== JSON.stringify(proto.expectedLookupResult)) {",
          "  throw new Error('prototype-key lookup mismatch');",
          "}",
          "",
          "console.log(JSON.stringify({ ok: true, node: process.version, exportsCount: runtimeKeys.length, mjsFiles }));",
        ].join('\n');

        const node24Bin = resolveVerifiedNode24();
        writeFileSync(join(isoDir, 'probe.mjs'), probeScript, 'utf8');
        const nodeRun = spawnSync(node24Bin, ['probe.mjs'], {
          cwd: isoDir,
          encoding: 'utf8',
          timeout: 20_000,
        });
        if (nodeRun.status !== 0) {
          throw new Error(`isolated Node 24 probe failed: ${nodeRun.stderr || nodeRun.stdout}`);
        }
        const parsed = JSON.parse(nodeRun.stdout.trim());
        expect(parsed.ok).toBe(true);
        expect(Number(String(parsed.node).replace(/^v/, '').split('.')[0])).toBeGreaterThanOrEqual(24);
        expect(parsed.exportsCount).toBeGreaterThanOrEqual(20);

        // 4. Strict JS/JSDoc typecheck over packages/ask-context-relay/*.mjs + index.d.mts
        const tscBin = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
        const checkJs = spawnSync(
          node24Bin,
          [
            tscBin,
            '--allowJs',
            '--checkJs',
            '--noEmit',
            '--strict',
            '--target',
            'ES2024',
            '--module',
            'nodenext',
            '--moduleResolution',
            'nodenext',
            '--lib',
            'ES2024',
            '--types',
            'node',
            join(PKG_DIR, 'wire.mjs'),
            join(PKG_DIR, 'lookup.mjs'),
            join(PKG_DIR, 'responder.mjs'),
            join(PKG_DIR, 'index.mjs'),
            join(PKG_DIR, 'index.d.mts'),
          ],
          { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30_000 },
        );
        if (checkJs.status !== 0) {
          throw new Error(`package checkJs failed:\n${checkJs.stdout}\n${checkJs.stderr}`);
        }
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    });
  });

  describe('2. exact status, wire/host separation, deterministic wireRequestId, prototype-key & cross-worker collision matrix', () => {
    test('runs shared JSON contract vectors end-to-end with exact 6-field stripping, deterministic wire IDs, and non-probing unavailable', async () => {
      const bus = createFakeRelayBus();
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs: number = CONTRACT_FIXTURE.clock.nowMs;
      const isOutOfScope = (req: LookupRequest) => req.question.startsWith('POLICY_FORBIDDEN:');

      const responder = createAskContextResponder({
        transport: bus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        laneMode: { kind: 'none' },
        now: () => nowMs,
        isOutOfScope,
      });

      const lookup = createAskContextLookup({
        transport: bus.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        laneMode: { kind: 'none' },
        waitBudgetMs: 100,
        initialPollMs: 1,
        maxPollMs: 5,
        maxPollsPerCall: 2,
        now: () => nowMs,
        sleep: async () => {
          await responder.pollOnce();
        },
      });

      // Turn 1 answered + deterministic wireRequestId + synthetic clock rebasing invariance
      const t1 = CONTRACT_FIXTURE.vectors.turn1Answered;
      expect(computeWireRequestId(t1.request)).toBe(t1.wireRequestId);
      expect(computeAskDigest(t1.request)).toBe(t1.askDigest);
      expect(buildAskEnvelope(t1.request)).toEqual(t1.wireAsk);
      const rebasedReq1: LookupRequest = { ...t1.request, expires: Date.now() + CONTRACT_FIXTURE.clock.relativeTtlMs };
      expect(computeWireRequestId(rebasedReq1)).toBe(t1.wireRequestId);
      expect(computeAskDigest(rebasedReq1)).toBe(t1.askDigest);

      const res1 = await lookup(t1.request);
      assertExactSixFieldSuccess(res1, t1.expectedLookupResult);
      expect(verifyExcerptEntry(CONTRACT_FIXTURE.approvedIndex[0], { job: t1.request.job, targetRevision: t1.request.revision })).toEqual(
        t1.expectedLookupResult,
      );

      // Larger coordinator index excerpt omitted from static packet
      const tWarranty = CONTRACT_FIXTURE.vectors.largerIndexOmittedFromPacket;
      const resWarranty = await lookup(tWarranty.request);
      assertExactSixFieldSuccess(resWarranty, tWarranty.expectedLookupResult);

      // Policy out_of_scope evaluated BEFORE any index access
      const throwingIndex = new Proxy([] as ExcerptEntry[], {
        get() {
          throw new Error('index must not be touched when isOutOfScope returns true');
        },
      });
      const tPolicy = CONTRACT_FIXTURE.vectors.policyOutOfScope;
      expect(lookupFromApprovedIndex(throwingIndex, tPolicy.request, { isOutOfScope })).toEqual({
        status: 'out_of_scope',
      });
      const resPolicy = await lookup(tPolicy.request);
      expect(resPolicy).toEqual({ status: 'out_of_scope' });

      // All 6 non-probing unavailable cases collapse identically
      for (const vec of CONTRACT_FIXTURE.vectors.unavailableNonProbing) {
        const res = await lookup(vec.request);
        expect(res).toEqual({ status: 'unavailable' });
      }

      // Escaped wire-oversize <=4096B quotes yields compact unavailable (not truncated JSON)
      const tEscaped = CONTRACT_FIXTURE.vectors.wireOversizeEscaped;
      const resEscaped = await lookup(tEscaped.request);
      expect(resEscaped).toEqual({ status: 'unavailable' });
      const lastCoordMsg = [...bus.messages].reverse().find((m) => m.from === coordinatorPeer);
      expect(lastCoordMsg).toBeDefined();
      expect(lastCoordMsg!.text.length).toBeLessThanOrEqual(DEFAULT_MAX_WIRE_CHARS);
      expect(parseWireEnvelope(lastCoordMsg!.text)).not.toBeNull();

      // Mutated payload reusing Turn-1 (job, worker, targetRevision, requestId) -> same wireRequestId, different askDigest -> conflict!
      const tMutated = CONTRACT_FIXTURE.vectors.conflictMutatedPayload;
      expect(computeWireRequestId(tMutated.mutatedRequest)).toBe(t1.wireRequestId);
      const sendsBeforeMutated = bus.sends.length;
      const resMutated = await lookup(tMutated.mutatedRequest);
      expect(resMutated).toEqual({ status: 'conflict' });
      expect(bus.sends.length).toBe(sendsBeforeMutated);

      // Prototype-key IDs (__proto__, constructor, toString)
      const tProto = CONTRACT_FIXTURE.vectors.prototypeKeyIds;
      const resProto = await lookup(tProto.request);
      assertExactSixFieldSuccess(resProto, tProto.expectedLookupResult);

      // Invalid local LookupRequest fails closed with unavailable and 0 relay sends
      const sendsBeforeInvalid = bus.sends.length;
      const resBad = await lookup({ ...t1.request, job: 'bad job with spaces!' });
      expect(resBad).toEqual({ status: 'unavailable' });
      expect(bus.sends.length).toBe(sendsBeforeInvalid);

      // Adapter never emits denied
      const resBadParent = await lookup(CONTRACT_FIXTURE.vectors.hostGateDeniedReference.request);
      expect('status' in resBadParent ? resBadParent.status : 'answered').not.toBe('denied');
    });

    test('conflicting trusted answers reduce to conflict independent of history order and parseable invalid answers collapse to unavailable', () => {
      const tConflict = CONTRACT_FIXTURE.vectors.conflictTwoDifferingAnswers;
      const coord = CONTRACT_FIXTURE.peers.coordinatorPeer;
      const [a1, a2] = tConflict.conflictingWireAnswers;
      const params = {
        trustedPeer: coord,
        requestId: tConflict.wireRequestId,
        job: tConflict.request.job,
        worker: tConflict.request.worker,
        targetRevision: tConflict.request.revision,
        expectedAskDigest: tConflict.askDigest,
      };
      const m1: RelayHistoryMessage = { id: '1', from: coord, text: JSON.stringify(a1), thread_id: null, created_at: null };
      const m2: RelayHistoryMessage = { id: '2', from: coord, text: JSON.stringify(a2), thread_id: null, created_at: null };
      expect(reduceAnswerMessages([m1, m2], params)).toEqual({ status: 'conflict' });
      expect(reduceAnswerMessages([m2, m1], params)).toEqual({ status: 'conflict' });

      // Duplicate identical answers deduplicate cleanly
      const dupResult = reduceAnswerMessages([m1, { ...m1, id: '3' }], params);
      assertExactSixFieldSuccess(dupResult!, CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult);

      // Parseable correlated invalid answer (bad sha256) collapses to unavailable
      const badAns = { ...a1, revision: sha256Hex('wrong-content') };
      const badMsg: RelayHistoryMessage = { id: '4', from: coord, text: JSON.stringify(badAns), thread_id: null, created_at: null };
      expect(reduceAnswerMessages([badMsg], params)).toEqual({ status: 'unavailable' });

      // Untrusted peer & uncorrelatable replacement never mask a valid answer
      const spoofed: RelayHistoryMessage = { id: '5', from: 'spoof-peer', text: JSON.stringify(a2), thread_id: null, created_at: null };
      const truncated: RelayHistoryMessage = { id: '6', from: coord, text: '[Relay: truncated message]', thread_id: null, created_at: null };
      const nullFrom: RelayHistoryMessage = { id: '7', from: null, text: JSON.stringify(a2), thread_id: null, created_at: null };
      const maskedRes = reduceAnswerMessages([spoofed, truncated, nullFrom, m1], params);
      assertExactSixFieldSuccess(maskedRes!, CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult);
    });

    test('two workers on the same (job, targetRevision) reusing req-1 produce distinct wireRequestIds and never cross answers (sequential, concurrent, post-restart)', async () => {
      const bus = createFakeRelayBus();
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs: number = CONTRACT_FIXTURE.clock.nowMs;
      const { worker0, worker1 } = CONTRACT_FIXTURE.vectors.crossWorkerSameCallId;

      expect(computeWireRequestId(worker0.request)).not.toBe(computeWireRequestId(worker1.request));

      const responder = createAskContextResponder({
        transport: bus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        laneMode: { kind: 'none' },
        now: () => nowMs,
      });

      const makeLookup = () =>
        createAskContextLookup({
          transport: bus.transportFor(hostPeer),
          coordinatorPeer,
          selfPeer: hostPeer,
          laneMode: { kind: 'none' },
          waitBudgetMs: 100,
          initialPollMs: 1,
          maxPollMs: 5,
          maxPollsPerCall: 3,
          now: () => nowMs,
          sleep: async () => {
            await responder.pollOnce();
          },
        });

      // Sequential
      const seqLookup = makeLookup();
      const r0 = await seqLookup(worker0.request);
      const r1 = await seqLookup(worker1.request);
      assertExactSixFieldSuccess(r0, worker0.expectedLookupResult);
      assertExactSixFieldSuccess(r1, worker1.expectedLookupResult);

      // Concurrent on fresh bus
      const bus2 = createFakeRelayBus();
      const responder2 = createAskContextResponder({
        transport: bus2.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        laneMode: { kind: 'none' },
        now: () => nowMs,
      });
      const concLookup = createAskContextLookup({
        transport: bus2.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        laneMode: { kind: 'none' },
        waitBudgetMs: 100,
        initialPollMs: 1,
        maxPollMs: 5,
        maxPollsPerCall: 4,
        now: () => nowMs,
        sleep: async () => {
          await responder2.pollOnce();
        },
      });
      const [c0, c1] = await Promise.all([concLookup(worker0.request), concLookup(worker1.request)]);
      assertExactSixFieldSuccess(c0, worker0.expectedLookupResult);
      assertExactSixFieldSuccess(c1, worker1.expectedLookupResult);

      // Post-restart (fresh lookup instance reading existing bus2 history, 0 new sends)
      const sendsBeforeRestart = bus2.sends.length;
      const restartLookup = createAskContextLookup({
        transport: bus2.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        laneMode: { kind: 'none' },
        waitBudgetMs: 50,
        now: () => nowMs,
        sleep: async () => {},
      });
      const [p0, p1] = await Promise.all([restartLookup(worker0.request), restartLookup(worker1.request)]);
      assertExactSixFieldSuccess(p0, worker0.expectedLookupResult);
      assertExactSixFieldSuccess(p1, worker1.expectedLookupResult);
      expect(bus2.sends.length).toBe(sendsBeforeRestart);
    });
  });

  describe('3. controlled-promise abort, strict zero-grace expiry, timeout clamping & unknown-send reconciliation', () => {
    test('pre-abort, strict zero-grace expiry, huge expires clamping, and post-await late answer suppression', async () => {
      const bus = createFakeRelayBus();
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs: number = CONTRACT_FIXTURE.clock.nowMs;
      const req = CONTRACT_FIXTURE.vectors.turn1Answered.request;

      const lookup = createAskContextLookup({
        transport: bus.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        now: () => nowMs,
        sleep: async () => {},
      });

      // Pre-aborted signal -> immediate pending, 0 sends
      const preAbort = new AbortController();
      preAbort.abort();
      expect(await lookup(req, { signal: preAbort.signal })).toEqual({ status: 'pending' });
      expect(bus.sends.length).toBe(0);

      // Strict expiry: now === expires and now > expires -> immediate pending, 0 sends
      expect(await lookup({ ...req, expires: nowMs })).toEqual({ status: 'pending' });
      expect(await lookup({ ...req, expires: nowMs - 1 })).toEqual({ status: 'pending' });
      expect(bus.sends.length).toBe(0);

      // Responder strictly skips now >= ask.expires (ZERO grace)
      bus.pushRaw({
        from: hostPeer,
        to: coordinatorPeer,
        text: JSON.stringify(buildAskEnvelope({ ...req, expires: nowMs })),
        thread_id: null,
        created_at: null,
      });
      const responder = createAskContextResponder({
        transport: bus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        now: () => nowMs,
      });
      const stats = await responder.pollOnce();
      expect(stats.answered).toBe(0);
      expect(stats.skipped).toBeGreaterThanOrEqual(1);

      // Huge expires (Number.MAX_SAFE_INTEGER) does not overflow AbortSignal.timeout
      const hugeBus = createFakeRelayBus();
      const hugeResp = createAskContextResponder({
        transport: hugeBus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        now: () => nowMs,
      });
      const hugeLookup = createAskContextLookup({
        transport: hugeBus.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 100,
        now: () => nowMs,
        sleep: async () => {
          await hugeResp.pollOnce();
        },
      });
      const hugeRes = await hugeLookup({ ...req, expires: Number.MAX_SAFE_INTEGER });
      assertExactSixFieldSuccess(hugeRes, CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult);

      // Post-await expiry recheck: clock passes req.expires while relayHistory is in flight -> drops late answer!
      let lateNow = CONTRACT_FIXTURE.clock.nowMs;
      const lateBus = createFakeRelayBus({
        onHistory: async () => {
          lateNow = req.expires;
          return {
            with: coordinatorPeer,
            messages: [
              {
                id: '1',
                from: coordinatorPeer,
                text: JSON.stringify(CONTRACT_FIXTURE.vectors.turn1Answered.wireAnswer),
                thread_id: null,
                created_at: null,
              },
            ],
          };
        },
      });
      const lateLookup = createAskContextLookup({
        transport: lateBus.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        now: () => lateNow,
        sleep: async () => {},
      });
      expect(await lateLookup(req)).toEqual({ status: 'pending' });
    });

    test('never-settling injected ops ignoring AbortSignal: cancel, original deadline bound, late reply ignored, late reject safe', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const fixtureReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
        const makeLiveReq = (ttlMs: number, requestId: string): LookupRequest => ({
          ...fixtureReq,
          requestId,
          expires: Date.now() + ttlMs,
        });
        const lateAnswerMsg = (req: LookupRequest) => {
          const ask = buildAskEnvelope(req);
          const env = buildAnswerEnvelope(ask, CONTRACT_FIXTURE.approvedIndex[0]);
          return { id: 'late-1', from: 'coord-peer', text: JSON.stringify(env), thread_id: null, created_at: null };
        };

        // 1) Never-settling relayHistory ignoring AbortSignal + caller cancel + late valid reply ignored
        {
          const req = makeLiveReq(5000, 'req-ignore-hist-cancel');
          const hung = makeControlledPromise<RelayHistoryResult>();
          let sawSignal = false;
          const lookup = createAskContextLookup({
            transport: {
              async relaySend() {
                throw new Error('should not send');
              },
              relayHistory(_args, opts) {
                sawSignal = opts?.signal instanceof AbortSignal;
                // Intentionally ignore opts.signal and never settle on abort
                return hung.promise;
              },
            },
            coordinatorPeer: 'coord-peer',
            selfPeer: 'host-peer',
            waitBudgetMs: 2000,
            callTimeoutMs: 1500,
          });
          const ac = new AbortController();
          const t0 = Date.now();
          const p = lookup(req, { signal: ac.signal });
          setTimeout(() => ac.abort(new Error('host-cancel')), 25);
          const res = await p;
          const elapsed = Date.now() - t0;
          expect(sawSignal).toBe(true);
          expect(res).toEqual({ status: 'pending' });
          // gstack-timing-ok: verifies prompt abort exit when injected relayHistory ignores AbortSignal
          expect(elapsed).toBeLessThan(400);
          // Late valid answer resolves AFTER abort -> must never be accepted or mutate outcome
          hung.resolve({ messages: [lateAnswerMsg(req)] });
          await Bun.sleep(20);
        }

        // 2) Never-settling relayHistory ignoring AbortSignal + original deadline (req.expires < waitBudgetMs) bounds waiting + late rejection safe
        {
          const req = makeLiveReq(70, 'req-ignore-hist-deadline');
          const hung = makeControlledPromise<RelayHistoryResult>();
          const lookup = createAskContextLookup({
            transport: {
              async relaySend() {
                return { ok: true };
              },
              relayHistory() {
                return hung.promise;
              },
            },
            coordinatorPeer: 'coord-peer',
            selfPeer: 'host-peer',
            waitBudgetMs: 2000,
            callTimeoutMs: 1500,
          });
          const t0 = Date.now();
          const res = await lookup(req);
          const elapsed = Date.now() - t0;
          expect(res).toEqual({ status: 'pending' });
          // gstack-timing-ok: verifies original deadline bounds never-settling relayHistory ignoring AbortSignal
          expect(elapsed).toBeGreaterThanOrEqual(50);
          // gstack-timing-ok: verifies original deadline bounds never-settling relayHistory ignoring AbortSignal
          expect(elapsed).toBeLessThan(400);
          // Late rejection AFTER timeout -> must NOT trigger unhandledRejection
          hung.reject(new Error('late-network-reset'));
          await Bun.sleep(20);
        }

        // 3) Never-settling relaySend + reconcile relayHistory both ignoring AbortSignal: original deadline strictly bounds total wait (never resets)
        {
          const req = makeLiveReq(5000, 'req-ignore-send-and-reconcile');
          const hungSend = makeControlledPromise<RelaySendResult>();
          const hungReconcile = makeControlledPromise<RelayHistoryResult>();
          let histCalls = 0;
          const lookup = createAskContextLookup({
            transport: {
              relayHistory() {
                histCalls++;
                if (histCalls === 1) return Promise.resolve({ messages: [] });
                return hungReconcile.promise;
              },
              relaySend() {
                return hungSend.promise;
              },
            },
            coordinatorPeer: 'coord-peer',
            selfPeer: 'host-peer',
            waitBudgetMs: 110,
            callTimeoutMs: 60,
            maxPollsPerCall: 5,
          });
          const t0 = Date.now();
          const res = await lookup(req);
          const elapsed = Date.now() - t0;
          expect(res).toEqual({ status: 'pending' });
          expect(histCalls).toBe(2);
          // gstack-timing-ok: verifies original deadline bounds multi-step send + reconcile when transport ignores AbortSignal
          expect(elapsed).toBeGreaterThanOrEqual(90);
          // gstack-timing-ok: verifies original deadline bounds multi-step send + reconcile when transport ignores AbortSignal
          expect(elapsed).toBeLessThan(450);
          // Late resolution of send + late valid answer on reconcile + late rejection must all be safely ignored
          hungSend.reject(new Error('late-send-err'));
          hungReconcile.resolve({ messages: [lateAnswerMsg(req)] });
          await Bun.sleep(20);
        }

        // 4) Never-settling sleep ignoring AbortSignal bounded by original deadline and caller cancel
        {
          const req = makeLiveReq(5000, 'req-ignore-sleep');
          const hungSleep = makeControlledPromise<void>();
          const lookup = createAskContextLookup({
            transport: {
              async relayHistory() {
                return { messages: [] };
              },
              async relaySend() {
                return { ok: true };
              },
            },
            coordinatorPeer: 'coord-peer',
            selfPeer: 'host-peer',
            waitBudgetMs: 80,
            callTimeoutMs: 1500,
            maxPollsPerCall: 4,
            sleep: () => hungSleep.promise,
          });
          const t0 = Date.now();
          const res = await lookup(req);
          const elapsed = Date.now() - t0;
          expect(res).toEqual({ status: 'pending' });
          // gstack-timing-ok: verifies original deadline bounds never-settling injected sleep ignoring AbortSignal
          expect(elapsed).toBeGreaterThanOrEqual(60);
          // gstack-timing-ok: verifies original deadline bounds never-settling injected sleep ignoring AbortSignal
          expect(elapsed).toBeLessThan(400);
          hungSleep.reject(new Error('late-sleep-err'));
          await Bun.sleep(20);
        }

        // 5) Responder pollOnce with never-settling relaySend ignoring AbortSignal aborts cleanly and stays safe on late reject
        {
          const req = makeLiveReq(5000, 'req-resp-ignore-send');
          const ask = buildAskEnvelope(req);
          const hungSend = makeControlledPromise<RelaySendResult>();
          const responder = createAskContextResponder({
            transport: {
              async relayHistory() {
                return {
                  messages: [{ id: 'ask-1', from: 'host-peer', text: JSON.stringify(ask), thread_id: null, created_at: null }],
                };
              },
              relaySend() {
                return hungSend.promise;
              },
            },
            hostPeer: 'host-peer',
            selfPeer: 'coord-peer',
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            callTimeoutMs: 1500,
          });
          const ac = new AbortController();
          const t0 = Date.now();
          const p = responder.pollOnce({ signal: ac.signal });
          setTimeout(() => ac.abort(new Error('resp-cancel')), 25);
          const stats = await p;
          const elapsed = Date.now() - t0;
          expect(stats.seen).toBe(1);
          expect(stats.answered).toBe(0);
          expect(stats.errors).toBe(1);
          // gstack-timing-ok: verifies prompt abort exit when responder relaySend ignores AbortSignal
          expect(elapsed).toBeLessThan(400);
          hungSend.reject(new Error('late-resp-send-err'));
          // gstack-timing-ok: yields macrotask turn so any unhandledRejection from late reject would fire before assertion
          await Bun.sleep(20);
        }

        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    test('hung relaySend / relayHistory abort cleanly, no-options undefined signal times out cleanly, and ambiguous send reconciles', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const req = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const nowMs: number = CONTRACT_FIXTURE.clock.nowMs;

      // 1. Mid-send abort with hung relaySend promise that ignores signal
      const hungSend = makeControlledPromise<RelaySendResult>();
      const busHungSend = createFakeRelayBus({
        onSend: () => hungSend.promise,
      });
      const acSend = new AbortController();
      const lookupHungSend = createAskContextLookup({
        transport: busHungSend.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 5_000,
        callTimeoutMs: 5_000,
        now: () => nowMs,
      });
      const sendP = lookupHungSend(req, { signal: acSend.signal });
      setTimeout(() => acSend.abort(), 15);
      expect(await sendP).toEqual({ status: 'pending' });
      hungSend.resolve({ message_id: 'late-ignored' });

      // 2. Mid-poll abort with hung relayHistory
      const hungHist = makeControlledPromise<RelayHistoryResult>();
      let histCalls = 0;
      const busHungPoll = createFakeRelayBus({
        onHistory: async () => {
          histCalls += 1;
          if (histCalls === 1) return { with: coordinatorPeer, messages: [] };
          return hungHist.promise;
        },
      });
      const acPoll = new AbortController();
      const lookupHungPoll = createAskContextLookup({
        transport: busHungPoll.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 5_000,
        callTimeoutMs: 5_000,
        initialPollMs: 1,
        now: () => nowMs,
      });
      const pollP = lookupHungPoll(req, { signal: acPoll.signal });
      setTimeout(() => acPoll.abort(), 20);
      expect(await pollP).toEqual({ status: 'pending' });
      hungHist.resolve({ with: coordinatorPeer, messages: [] });

      // 3. No-options (undefined signal) stalled initial read on BOTH lookup and pollOnce terminates via callTimeoutMs
      const forever = makeControlledPromise<RelayHistoryResult>();
      const busStall = createFakeRelayBus({
        onHistory: () => forever.promise,
      });
      const lookupNoOpt = createAskContextLookup({
        transport: busStall.transportFor(hostPeer),
        coordinatorPeer,
        callTimeoutMs: 25,
        waitBudgetMs: 40,
        now: () => nowMs,
      });
      expect(await lookupNoOpt(req)).toEqual({ status: 'pending' });

      const responderNoOpt = createAskContextResponder({
        transport: busStall.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        callTimeoutMs: 25,
        now: () => nowMs,
      });
      const stalledStats = await responderNoOpt.pollOnce();
      expect(stalledStats.errors).toBeGreaterThanOrEqual(1);
      forever.resolve({ with: hostPeer, messages: [] });

      // 4. Ambiguous relaySend commits-then-rejects -> reconciles via relayHistory while active
      const busAmbig = createFakeRelayBus({
        onSend: async (_sender, args) => {
          busAmbig.pushRaw({ from: hostPeer, to: args.to, text: args.text, thread_id: null, created_at: null });
          busAmbig.pushRaw({
            from: coordinatorPeer,
            to: hostPeer,
            text: JSON.stringify(CONTRACT_FIXTURE.vectors.turn1Answered.wireAnswer),
            thread_id: null,
            created_at: null,
          });
          throw new Error('ECONNRESET after commit');
        },
      });
      const lookupAmbig = createAskContextLookup({
        transport: busAmbig.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 100,
        initialPollMs: 1,
        now: () => nowMs,
        sleep: async () => {},
      });
      const ambigRes = await lookupAmbig(req);
      assertExactSixFieldSuccess(ambigRes, CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult);
      expect(busAmbig.sends.length).toBe(1);
    });
  });

  describe('4. two dependent turns, pending/disconnect/reopen resume, expired-ask guard & evicted parent', () => {
    test('Turn 1 -> Turn 2 pending -> 60s tick resume with read-before-send = 1 send, expired-ask refresh & evicted parent', async () => {
      const bus = createFakeRelayBus();
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      let nowMs: number = CONTRACT_FIXTURE.clock.nowMs;
      const t1 = CONTRACT_FIXTURE.vectors.turn1Answered;
      const t2 = CONTRACT_FIXTURE.vectors.turn2DependentRestartResume;

      const responder = createAskContextResponder({
        transport: bus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        now: () => nowMs,
      });

      const makeLookup = (autoPoll: boolean) =>
        createAskContextLookup({
          transport: bus.transportFor(hostPeer),
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 20,
          initialPollMs: 1,
          maxPollMs: 5,
          maxPollsPerCall: 2,
          now: () => nowMs,
          sleep: async () => {
            if (autoPoll) await responder.pollOnce();
          },
        });

      // Turn 1 answered
      assertExactSixFieldSuccess(await makeLookup(true)(t1.request), t1.expectedLookupResult);

      // Evict Turn 1 completely from unlaned 100-message window before Turn 2 starts
      for (let i = 0; i < 110; i += 1) {
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: `noise-after-t1-${i}`, thread_id: null, created_at: null });
      }

      // Turn 2 (inReplyTo: req-1) with no coordinator tick yet -> pending, exactly 1 host relaySend
      const hostSends = () => bus.sends.filter((s) => s.sender === hostPeer).length;
      const hostSendsBeforeT2 = hostSends();
      expect(await makeLookup(false)(t2.request)).toEqual({ status: 'pending' });
      expect(hostSends()).toBe(hostSendsBeforeT2 + 1);

      // Disconnect + fresh lookup instance + 30s fake clock advance before coordinator runs -> read-before-send skips duplicate send!
      nowMs += 30_000;
      expect(await makeLookup(false)(t2.request)).toEqual({ status: 'pending' });
      expect(hostSends()).toBe(hostSendsBeforeT2 + 1);

      // 60s fallback coordinator tick runs pollOnce -> answers Turn 2 (even though req-1 was evicted!)
      nowMs += 30_000;
      const tickStats = await responder.pollOnce();
      expect(tickStats.answered).toBe(1);

      // Fresh host lookup instance resumes -> reads answer with 0 extra host sends!
      const resumed = await makeLookup(false)(t2.request);
      assertExactSixFieldSuccess(resumed, t2.phase2AfterDisconnectAndReopen.expectedLookupResult);
      expect(hostSends()).toBe(hostSendsBeforeT2 + 1);

      // Expired-ask deadlock guard: expired matching ask in history must NOT suppress a fresh live send
      const busExp = createFakeRelayBus();
      const expTime = CONTRACT_FIXTURE.clock.nowMs - 5_000;
      const freshExpires = CONTRACT_FIXTURE.clock.nowMs + 60_000;
      const oldAsk = buildAskEnvelope({ ...t1.request, expires: expTime });
      busExp.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(oldAsk), thread_id: null, created_at: null });
      const respExp = createAskContextResponder({
        transport: busExp.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        now: () => CONTRACT_FIXTURE.clock.nowMs,
      });
      const lookupExp = createAskContextLookup({
        transport: busExp.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 50,
        initialPollMs: 1,
        now: () => CONTRACT_FIXTURE.clock.nowMs,
        sleep: async () => {
          await respExp.pollOnce();
        },
      });
      const freshRes = await lookupExp({ ...t1.request, expires: freshExpires });
      assertExactSixFieldSuccess(freshRes, t1.expectedLookupResult);
      expect(busExp.sends.filter((s) => s.sender === hostPeer).length).toBe(1);
    });
  });

  describe('5. wire realism, mixed peers, responder trust, escaping & 100/1000 overflow recovery', () => {
    test('supports unlaned box, fixed-lane remote, key-http (no relay_inbox), mixed box<->remote, missing metadata, responder trust & stateless skip', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs: number = CONTRACT_FIXTURE.clock.nowMs;
      const t1 = CONTRACT_FIXTURE.vectors.turn1Answered;

      for (const cfg of [
        { boxPeer: coordinatorPeer, laneMode: { kind: 'none' } as LaneMode, keyHttp: new Set([hostPeer]) },
        { boxPeer: hostPeer, laneMode: { kind: 'none' } as LaneMode, keyHttp: new Set<string>() },
        { boxPeer: undefined, laneMode: { kind: 'fixed', lane: 'ask-context' } as LaneMode, keyHttp: new Set([hostPeer]) },
      ]) {
        const bus = createFakeRelayBus({
          boxPeer: cfg.boxPeer,
          keyHttpPeers: cfg.keyHttp,
          omitMetadata: true,
        });
        // Inject spoofed ask + forged askDigest ask + uncorrelatable truncation noise
        bus.pushRaw({
          from: 'untrusted-peer',
          to: coordinatorPeer,
          text: JSON.stringify(t1.wireAsk),
          ...(cfg.laneMode.kind === 'fixed' ? { lane: cfg.laneMode.lane } : {}),
          thread_id: null,
          created_at: null,
        });
        bus.pushRaw({
          from: hostPeer,
          to: coordinatorPeer,
          text: JSON.stringify({ ...t1.wireAsk, askDigest: sha256Hex('forged-digest') }),
          ...(cfg.laneMode.kind === 'fixed' ? { lane: cfg.laneMode.lane } : {}),
          thread_id: null,
          created_at: null,
        });
        bus.pushRaw({
          from: coordinatorPeer,
          to: hostPeer,
          text: '[Relay: truncated due to size]',
          ...(cfg.laneMode.kind === 'fixed' ? { lane: cfg.laneMode.lane } : {}),
          thread_id: null,
          created_at: null,
        });

        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          laneMode: cfg.laneMode,
          now: () => nowMs,
        });

        // Responder ignores spoofed and forged-digest asks
        const preStats = await responder.pollOnce();
        expect(preStats.answered).toBe(0);

        const lookup = createAskContextLookup({
          transport: bus.transportFor(hostPeer),
          coordinatorPeer,
          selfPeer: hostPeer,
          laneMode: cfg.laneMode,
          waitBudgetMs: 100,
          initialPollMs: 1,
          now: () => nowMs,
          sleep: async () => {
            await responder.pollOnce();
          },
        });
        const res = await lookup(t1.request);
        assertExactSixFieldSuccess(res, t1.expectedLookupResult);

        // Second pollOnce sees self-authored valid answer and skips (0 extra coordinator sends)
        const coordSendsBefore = bus.sends.filter((s) => s.sender === coordinatorPeer).length;
        const secondPoll = await responder.pollOnce();
        expect(secondPoll.answered).toBe(0);
        expect(secondPoll.skipped).toBeGreaterThanOrEqual(1);
        expect(bus.sends.filter((s) => s.sender === coordinatorPeer).length).toBe(coordSendsBefore);
      }

      // Conflicting live asks for same (job, worker, targetRevision, requestId) with distinct digests -> 1 conflict reply across repeated polls
      const conflictBus = createFakeRelayBus();
      const askA = buildAskEnvelope(t1.request);
      const askB = buildAskEnvelope({ ...t1.request, question: 'Different mutated question on same requestId' });
      conflictBus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askA), thread_id: null, created_at: null });
      conflictBus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askB), thread_id: null, created_at: null });
      const conflictResp = createAskContextResponder({
        transport: conflictBus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        now: () => nowMs,
      });
      const cPoll1 = await conflictResp.pollOnce();
      expect(cPoll1.conflicts).toBe(1);
      expect(cPoll1.answered).toBe(1);
      const cPoll2 = await conflictResp.pollOnce();
      expect(cPoll2.answered).toBe(0);
      expect(conflictBus.sends.filter((s) => s.sender === coordinatorPeer).length).toBe(1);
    });

    test('UTF-16 wire cap boundaries (5800/5801), max 128-char IDs, 4096B CJK/emoji success & 4096B quotes/control-char compact unavailable', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs: number = CONTRACT_FIXTURE.clock.nowMs;
      const maxJob = 'j'.repeat(128);
      const maxWorker = 'w'.repeat(128);
      const maxTargetRev = 'r'.repeat(128);
      const maxReqId = 'q'.repeat(128);
      const maxInReplyTo = 'p'.repeat(128);
      const maxSource = 's'.repeat(128);

      const cjkText = '中'.repeat(1365);
      expect(Buffer.byteLength(cjkText, 'utf8')).toBe(4095);
      const emojiText = '🚀'.repeat(1024);
      expect(Buffer.byteLength(emojiText, 'utf8')).toBe(4096);
      const ctrlText = '\u0001'.repeat(1200);
      expect(Buffer.byteLength(ctrlText, 'utf8')).toBe(1200);
      const quoteText = '"'.repeat(3200);

      const entries: ExcerptEntry[] = [
        { job: maxJob, targetRevision: maxTargetRev, scope: 'public', source: maxSource, revision: sha256Hex(cjkText), text: cjkText, keywords: ['cjk', 'unicode', 'boundary'] },
        { job: maxJob, targetRevision: maxTargetRev, scope: 'public', source: 'emoji-policy', revision: sha256Hex(emojiText), text: emojiText, keywords: ['emoji', 'rocket', 'surrogate'] },
        { job: maxJob, targetRevision: maxTargetRev, scope: 'public', source: 'ctrl-policy', revision: sha256Hex(ctrlText), text: ctrlText, keywords: ['control', 'escaped', 'char'] },
        { job: maxJob, targetRevision: maxTargetRev, scope: 'public', source: 'quote-policy', revision: sha256Hex(quoteText), text: quoteText, keywords: ['quotes', 'escaped', 'heavy'] },
      ];

      const bus = createFakeRelayBus();
      const responder = createAskContextResponder({
        transport: bus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: entries,
        now: () => nowMs,
      });
      const lookup = createAskContextLookup({
        transport: bus.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 100,
        initialPollMs: 1,
        now: () => nowMs,
        sleep: async () => {
          await responder.pollOnce();
        },
      });

      const cjkRes = await lookup({
        job: maxJob,
        worker: maxWorker,
        revision: maxTargetRev,
        requestId: maxReqId,
        inReplyTo: maxInReplyTo,
        question: 'Fetch the cjk unicode boundary excerpt',
        reason: 'Max ID length and 4095B CJK test',
        expires: nowMs + 60_000,
      });
      assertExactSixFieldSuccess(cjkRes, {
        job: maxJob,
        targetRevision: maxTargetRev,
        scope: 'public',
        source: maxSource,
        revision: sha256Hex(cjkText),
        text: cjkText,
      });

      const emojiRes = await lookup({
        job: maxJob,
        worker: maxWorker,
        revision: maxTargetRev,
        requestId: 'req-emoji',
        question: 'Fetch the emoji rocket surrogate excerpt',
        reason: '4096B emoji surrogate pair test',
        expires: nowMs + 60_000,
      });
      assertExactSixFieldSuccess(emojiRes, {
        job: maxJob,
        targetRevision: maxTargetRev,
        scope: 'public',
        source: 'emoji-policy',
        revision: sha256Hex(emojiText),
        text: emojiText,
      });

      expect(
        await lookup({
          job: maxJob,
          worker: maxWorker,
          revision: maxTargetRev,
          requestId: 'req-ctrl',
          question: 'Fetch the control escaped char excerpt',
          reason: 'Tests control char escaping overflow',
          expires: nowMs + 60_000,
        }),
      ).toEqual({ status: 'unavailable' });
      expect(
        await lookup({
          job: maxJob,
          worker: maxWorker,
          revision: maxTargetRev,
          requestId: 'req-quote',
          question: 'Fetch the quotes escaped heavy excerpt',
          reason: 'Tests heavy quote escaping overflow',
          expires: nowMs + 60_000,
        }),
      ).toEqual({ status: 'unavailable' });

      const baseAsk = buildAskEnvelope({
        job: 'job-0',
        worker: 'worker-0',
        revision: 'rev-0',
        requestId: 'req-b',
        question: 'x',
        reason: 'boundary',
        expires: nowMs + 60_000,
      });
      const baseLen = JSON.stringify(baseAsk).length;
      const exact5800 = { ...baseAsk, question: 'x' + 'a'.repeat(5800 - baseLen) };
      const over5801 = { ...baseAsk, question: 'x' + 'a'.repeat(5801 - baseLen) };
      expect(serializeWireEnvelope(exact5800, 5800).ok).toBe(true);
      expect(serializeWireEnvelope(over5801, 5800).ok).toBe(false);

      const sendsBeforeOverAsk = bus.sends.length;
      const overAskRes = await lookup({
        job: maxJob,
        worker: maxWorker,
        revision: maxTargetRev,
        requestId: 'req-over-ask',
        question: 'q'.repeat(5800),
        reason: 'too large to serialize inside 5800 wire chars',
        expires: nowMs + 60_000,
      });
      expect(overAskRes).toEqual({ status: 'unavailable' });
      expect(bus.sends.length).toBe(sendsBeforeOverAsk);
    });

    test('history overflow (>100 returned unlaned AND >1000 scanned laned) stays pending and recovers on same-requestId resume while saturated', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs: number = CONTRACT_FIXTURE.clock.nowMs;
      const t1 = CONTRACT_FIXTURE.vectors.turn1Answered;

      // Case A: Unlaned >100 returned overflow
      const busUnlaned = createFakeRelayBus({ maxReturned: 100 });
      const respUnlaned = createAskContextResponder({
        transport: busUnlaned.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        laneMode: { kind: 'none' },
        now: () => nowMs,
      });
      const lookupUnlaned = createAskContextLookup({
        transport: busUnlaned.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        laneMode: { kind: 'none' },
        waitBudgetMs: 30,
        initialPollMs: 1,
        maxPollsPerCall: 2,
        now: () => nowMs,
        sleep: async () => {},
      });

      expect(await lookupUnlaned(t1.request)).toEqual({ status: 'pending' });
      expect((await respUnlaned.pollOnce()).answered).toBe(1);
      for (let i = 0; i < 115; i += 1) {
        busUnlaned.pushRaw({ from: hostPeer, to: coordinatorPeer, text: `flood-unlaned-${i}`, thread_id: null, created_at: null });
      }
      expect(await lookupUnlaned(t1.request)).toEqual({ status: 'pending' });
      expect((await respUnlaned.pollOnce()).answered).toBe(1);
      assertExactSixFieldSuccess(await lookupUnlaned(t1.request), t1.expectedLookupResult);

      // Case B: Laned >1000 internal scan overflow
      const laneMode: LaneMode = { kind: 'fixed', lane: 'ask-context' };
      const busLaned = createFakeRelayBus({ maxReturned: 100, maxLaneScanned: 1000 });
      const respLaned = createAskContextResponder({
        transport: busLaned.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        laneMode,
        now: () => nowMs,
      });
      const lookupLaned = createAskContextLookup({
        transport: busLaned.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        laneMode,
        waitBudgetMs: 30,
        initialPollMs: 1,
        maxPollsPerCall: 2,
        now: () => nowMs,
        sleep: async () => {},
      });
      expect(await lookupLaned(t1.request)).toEqual({ status: 'pending' });
      expect((await respLaned.pollOnce()).answered).toBe(1);
      for (let i = 0; i < 1050; i += 1) {
        busLaned.pushRaw({ from: hostPeer, to: coordinatorPeer, text: `other-lane-noise-${i}`, lane: 'other-lane', thread_id: null, created_at: null });
      }
      expect(await lookupLaned(t1.request)).toEqual({ status: 'pending' });
      expect((await respLaned.pollOnce()).answered).toBe(1);
      assertExactSixFieldSuccess(await lookupLaned(t1.request), t1.expectedLookupResult);
    });
  });

  describe('6. synthetic multi-worker isolation (10-wide waves) & 100-outstanding fair-resumption drain (polling-only does not guarantee completion; not a live throughput claim)', () => {
    test('10-wide batched waves (100 workers total across 10 waves x 2 dependent turns with duplicates, disconnects, cancels, expiries & spoofing) prove cross-worker isolation with zero crossed answers', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs: number = CONTRACT_FIXTURE.clock.nowMs;
      const WORKER_COUNT = 100;
      const SHARED_JOBS = 10;
      const laneMode: LaneMode = { kind: 'fixed', lane: 'ask-context' };

      const entries: ExcerptEntry[] = [];
      const expectedT1 = new Map<string, LookupSuccess>();
      const expectedT2 = new Map<string, LookupSuccess>();
      const reqsT1: LookupRequest[] = [];
      const reqsT2: LookupRequest[] = [];

      for (let w = 0; w < WORKER_COUNT; w += 1) {
        const jobIdx = w % SHARED_JOBS;
        const job = w === 0 ? '__proto__' : `job-sim-${jobIdx}`;
        const worker = w === 1 ? 'constructor' : `worker-sim-${w}`;
        const targetRevision = sha256Hex(`packet:${job}:rev-1`);
        const token1 = `alpha${w}key`;
        const token2 = `beta${w}clause`;
        const text1 = `Synthetic public rule ${token1} for ${job} worker slot ${w}: initial threshold is ${10 + w} days.`;
        const text2 = `Synthetic public follow-up ${token2} for ${job} worker slot ${w}: holiday extension adds ${1 + (w % 5)} days.`;
        const rev1 = sha256Hex(text1);
        const rev2 = sha256Hex(text2);
        const source1 = `policy-${jobIdx}-w${w}-t1`;
        const source2 = `policy-${jobIdx}-w${w}-t2`;

        entries.push({ job, targetRevision, scope: 'public', source: source1, revision: rev1, text: text1, keywords: [token1, 'threshold', `slot${w}`] });
        entries.push({ job, targetRevision, scope: 'public', source: source2, revision: rev2, text: text2, keywords: [token2, 'holiday', `slot${w}`] });
        const privText = `Private decoy ${token1} ${token2} slot${w} must never leak.`;
        entries.push({ job, targetRevision, scope: 'private', source: `priv-${w}`, revision: sha256Hex(privText), text: privText, keywords: [token1, token2, `slot${w}`] });

        const key = `${job}|${worker}`;
        expectedT1.set(key, { job, targetRevision, scope: 'public', source: source1, revision: rev1, text: text1 });
        expectedT2.set(key, { job, targetRevision, scope: 'public', source: source2, revision: rev2, text: text2 });

        reqsT1.push({
          job,
          worker,
          revision: targetRevision,
          requestId: 'req-1',
          question: `What is the ${token1} threshold for slot${w}?`,
          reason: `Turn 1 missing ${token1} threshold`,
          expires: w === 97 ? nowMs - 1 : nowMs + 300_000,
        });
        reqsT2.push({
          job,
          worker,
          revision: targetRevision,
          requestId: 'req-2',
          inReplyTo: 'req-1',
          question: `What is the ${token2} holiday extension for slot${w}?`,
          reason: `Turn 2 dependent on ${token1} for ${token2}`,
          expires: nowMs + 300_000,
        });
      }

      const bus = createFakeRelayBus({ maxReturned: 100, maxLaneScanned: 1000 });
      const responder = createAskContextResponder({
        transport: bus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: entries,
        laneMode,
        maxResponsesPerPoll: 20,
        now: () => nowMs,
      });

      const makeLookup = () =>
        createAskContextLookup({
          transport: bus.transportFor(hostPeer),
          coordinatorPeer,
          selfPeer: hostPeer,
          laneMode,
          waitBudgetMs: 500,
          initialPollMs: 1,
          maxPollMs: 2,
          maxPollsPerCall: 0,
          now: () => nowMs,
          sleep: async () => {},
        });

      const BATCH_SIZE = 10;
      let answeredT1 = 0;
      let answeredT2 = 0;

      for (let start = 0; start < WORKER_COUNT; start += BATCH_SIZE) {
        const batchIndices = Array.from({ length: Math.min(BATCH_SIZE, WORKER_COUNT - start) }, (_, i) => start + i);
        bus.pushRaw({
          from: 'spoof-peer',
          to: hostPeer,
          lane: 'ask-context',
          text: JSON.stringify(
            buildAnswerEnvelope(
              buildAskEnvelope(reqsT1[start]!),
              expectedT1.get(`${reqsT1[start]!.job}|${reqsT1[start]!.worker}`)!,
            ),
          ),
          thread_id: null,
          created_at: null,
        });

        const lookupWave1 = makeLookup();
        const t1Initial = await Promise.all(
          batchIndices.map((idx) => {
            if (idx === 98) {
              const ac = new AbortController();
              ac.abort();
              return lookupWave1(reqsT1[idx]!, { signal: ac.signal });
            }
            return lookupWave1(reqsT1[idx]!);
          }),
        );
        for (const r of t1Initial) expect(r).toEqual({ status: 'pending' });

        const lastAskMsg = bus.messages.findLast((m) => m.from === hostPeer && m.lane === 'ask-context');
        if (lastAskMsg) {
          bus.pushRaw({ from: hostPeer, to: coordinatorPeer, lane: 'ask-context', text: lastAskMsg.text, thread_id: null, created_at: null });
        }

        await responder.pollOnce();

        const lookupResume1 = makeLookup();
        const t1Resolved = await Promise.all(
          batchIndices.map((idx) => {
            if (idx === 98) {
              const ac = new AbortController();
              ac.abort();
              return lookupResume1(reqsT1[idx]!, { signal: ac.signal });
            }
            return lookupResume1(reqsT1[idx]!);
          }),
        );

        const activeForT2: number[] = [];
        for (let i = 0; i < batchIndices.length; i += 1) {
          const idx = batchIndices[i]!;
          const res = t1Resolved[i]!;
          if (idx === 97 || idx === 98) {
            expect(res).toEqual({ status: 'pending' });
          } else {
            const exp = expectedT1.get(`${reqsT1[idx]!.job}|${reqsT1[idx]!.worker}`)!;
            assertExactSixFieldSuccess(res, exp);
            answeredT1 += 1;
            activeForT2.push(idx);
          }
        }

        const lookupWave2 = makeLookup();
        const t2Initial = await Promise.all(activeForT2.map((idx) => lookupWave2(reqsT2[idx]!)));
        for (const r of t2Initial) expect(r).toEqual({ status: 'pending' });

        await responder.pollOnce();

        const lookupResume2 = makeLookup();
        const t2Resolved = await Promise.all(activeForT2.map((idx) => lookupResume2(reqsT2[idx]!)));
        for (let i = 0; i < activeForT2.length; i += 1) {
          const idx = activeForT2[i]!;
          const exp = expectedT2.get(`${reqsT2[idx]!.job}|${reqsT2[idx]!.worker}`)!;
          assertExactSixFieldSuccess(t2Resolved[i]!, exp);
          answeredT2 += 1;
        }
      }

      expect(answeredT1).toBe(98);
      expect(answeredT2).toBe(98);
    });

    // Fair caller-resumption recipe for the fixed 100-message relay history window:
    //   1. Replay with the exact same grant and call/payload IDs (same job, worker, revision,
    //      requestId, question, reason, inReplyTo -> identical deterministic wireRequestId & askDigest).
    //   2. Serve bounded groups (<= maxResponsesPerPoll, fitting inside the 100-message window)
    //      using read-before-send so visible answers are collected without extra sends.
    //   3. Reconcile history first to retire answered/conflict/unavailable callers, then fairly
    //      revisit still-unresolved callers strictly under their original expires deadlines.
    //   4. Exact call/payload replay carries no extra host quota charge.
    //   5. Never spin or promise completion on expired rights (now >= expires returns pending
    //      with zero sends). Responder polling alone does NOT guarantee completion when
    //      simultaneous outstanding asks saturate the fixed 100-message window.
    test('100 synthetic callers started before first poll (98 live + 1 cancelled + 1 expired): polling-only leaves evicted asks unresolved; bounded fair caller resumption drains all 98 under original deadlines with zero crossed answers (not a live throughput claim)', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs: number = CONTRACT_FIXTURE.clock.nowMs;
      const laneMode: LaneMode = { kind: 'fixed', lane: 'ask-context' };
      const WORKER_COUNT = 100;

      const entries: ExcerptEntry[] = [];
      const reqsT1: LookupRequest[] = [];
      const reqsT2: LookupRequest[] = [];
      const expectedT1 = new Map<string, LookupSuccess>();
      const expectedT2 = new Map<string, LookupSuccess>();

      for (let i = 0; i < WORKER_COUNT; i += 1) {
        const w = `fw-worker-${String(i).padStart(3, '0')}`;
        const job = i < 50 ? 'job-fullwave-shared' : `job-fullwave-${String(i).padStart(3, '0')}`;
        const targetRev = sha256Hex(`${job}:fw-packet:v1`);
        const t1Text = `Full-wave clause alpha${i} for ${w} specifies fee code fwA${i}.`;
        const t2Text = `Full-wave clause beta${i} for ${w} follows alpha${i} with grace fwB${i}.`;
        const e1: ExcerptEntry = {
          job,
          targetRevision: targetRev,
          revision: sha256Hex(t1Text),
          scope: 'public',
          source: `fw/${w}/t1`,
          text: t1Text,
          keywords: [`alpha${i}`, `fwA${i}`, w],
        };
        const e2: ExcerptEntry = {
          job,
          targetRevision: targetRev,
          revision: sha256Hex(t2Text),
          scope: 'public',
          source: `fw/${w}/t2`,
          text: t2Text,
          keywords: [`beta${i}`, `fwB${i}`, w],
        };
        entries.push(e1, e2);
        expectedT1.set(w, { job, targetRevision: targetRev, revision: e1.revision, scope: 'public', source: e1.source, text: e1.text });
        expectedT2.set(w, { job, targetRevision: targetRev, revision: e2.revision, scope: 'public', source: e2.source, text: e2.text });
        reqsT1.push({
          job,
          worker: w,
          revision: targetRev,
          requestId: 'req-1',
          question: `What is alpha${i} fee code fwA${i} for ${w}?`,
          reason: `Need alpha${i} for ${w}`,
          expires: i === 99 ? nowMs - 1 : nowMs + 600_000 + i,
        });
        reqsT2.push({
          job,
          worker: w,
          revision: targetRev,
          requestId: 'req-2',
          inReplyTo: 'req-1',
          question: `What is beta${i} grace fwB${i} for ${w}?`,
          reason: `Follow-up beta${i} for ${w}`,
          expires: nowMs + 600_000 + i,
        });
      }

      const bus = createFakeRelayBus({ maxReturned: 100, maxLaneScanned: 1000 });
      const responder = createAskContextResponder({
        transport: bus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: entries,
        laneMode,
        maxResponsesPerPoll: 20,
        now: () => nowMs,
      });
      const makeLookup = () =>
        createAskContextLookup({
          transport: bus.transportFor(hostPeer),
          coordinatorPeer,
          selfPeer: hostPeer,
          laneMode,
          waitBudgetMs: 500,
          maxPollsPerCall: 0,
          now: () => nowMs,
        });

      // Submit ALL 100 synthetic callers concurrently BEFORE any responder pollOnce()
      const allPending = await Promise.all(
        reqsT1.map((req, idx) => {
          const lookup = makeLookup();
          if (idx === 98) {
            const ac = new AbortController();
            ac.abort();
            return lookup(req, { signal: ac.signal });
          }
          return lookup(req);
        }),
      );
      for (const r of allPending) expect(r).toEqual({ status: 'pending' });
      // Inject 15 unrelated/spoof messages so earliest asks are actively evicted past the 100-message window before draining
      for (let n = 0; n < 15; n += 1) {
        bus.pushRaw({
          from: n % 2 === 0 ? 'spoof-peer' : hostPeer,
          to: coordinatorPeer,
          lane: 'ask-context',
          text: `unrelated-noise-${n}`,
          thread_id: null,
          created_at: null,
        });
      }
      expect(bus.messages.length).toBeGreaterThan(100);

      // Fair bounded drain + resume schedule:
      // 1) Drain visible asks in <= 20/poll bursts, letting each newly answered caller collect its answer and retire.
      // 2) Once the visible queue is drained, still-pending callers (whose asks were evicted) resume in bounded <= 20 waves.
      const pendingT1 = new Set<number>(Array.from({ length: 98 }, (_, i) => i));
      const resolvedT1 = new Map<number, LookupSuccess>();
      let maxSendsInAnyPoll = 0;
      let sawEvictionReissue = false;

      for (let round = 0; round < 12 && pendingT1.size > 0; round += 1) {
        // Drain all currently visible asks with bounded 20/poll ticks
        for (let tick = 0; tick < 8; tick += 1) {
          const sendsBefore = bus.sends.filter((s) => s.sender === coordinatorPeer).length;
          const stats = await responder.pollOnce();
          const sendsDelta = bus.sends.filter((s) => s.sender === coordinatorPeer).length - sendsBefore;
          maxSendsInAnyPoll = Math.max(maxSendsInAnyPoll, sendsDelta);
          expect(sendsDelta).toBeLessThanOrEqual(20);
          if (stats.answered === 0) break;

          // Callers check current history window (read-only peek if answer landed; only collect resolved callers)
          const historySnap = (await bus.transportFor(hostPeer).relayHistory({ with: coordinatorPeer, limit: 100, lane: 'ask-context' })).messages ?? [];
          const readyIdx = [...pendingT1].filter((idx) => {
            const ask = buildAskEnvelope(reqsT1[idx]!);
            return reduceAnswerMessages(historySnap, {
              trustedPeer: coordinatorPeer,
              requestId: ask.requestId,
              job: ask.job,
              worker: ask.worker,
              targetRevision: ask.targetRevision,
              expectedAskDigest: ask.askDigest,
            }) !== null;
          });
          for (const idx of readyIdx) {
            const res = await makeLookup()(reqsT1[idx]!);
            assertExactSixFieldSuccess(res, expectedT1.get(reqsT1[idx]!.worker)!);
            resolvedT1.set(idx, res as LookupSuccess);
            pendingT1.delete(idx);
          }
        }
        // Polling-only without caller resumption cannot drain evicted asks from the 100-message window
        if (round === 0) expect(pendingT1.size).toBeGreaterThan(0);
        // Fairly revisit unresolved evicted callers in bounded batches of 20 under original deadlines
        // (exact same grant/call/payload IDs, read-before-send, reconcile-first, zero extra quota charge)
        if (pendingT1.size > 0) {
          sawEvictionReissue = true;
          const batch = [...pendingT1].slice(0, 20);
          const resumed = await Promise.all(batch.map((idx) => makeLookup()(reqsT1[idx]!)));
          for (let i = 0; i < batch.length; i += 1) {
            const idx = batch[i]!;
            const res = resumed[i]!;
            if (isLookupSuccess(res)) {
              assertExactSixFieldSuccess(res, expectedT1.get(reqsT1[idx]!.worker)!);
              resolvedT1.set(idx, res);
              pendingT1.delete(idx);
            } else {
              expect(res).toEqual({ status: 'pending' });
            }
          }
        }
      }

      expect(sawEvictionReissue).toBe(true);
      expect(maxSendsInAnyPoll).toBeLessThanOrEqual(20);
      expect(resolvedT1.size).toBe(98);
      // Cancelled (#98) and expired (#99) stay pending
      const ac98 = new AbortController();
      ac98.abort();
      expect(await makeLookup()(reqsT1[98]!, { signal: ac98.signal })).toEqual({ status: 'pending' });
      expect(await makeLookup()(reqsT1[99]!)).toEqual({ status: 'pending' });

      // Linked Turn 2 (inReplyTo: req-1) for all 98 live callers: submit all 98 concurrently before draining, then drain fairly
      const t2Submit = await Promise.all(Array.from({ length: 98 }, (_, idx) => makeLookup()(reqsT2[idx]!)));
      for (const r of t2Submit) expect(r).toEqual({ status: 'pending' });
      const pendingT2 = new Set<number>(Array.from({ length: 98 }, (_, i) => i));
      for (let round = 0; round < 10 && pendingT2.size > 0; round += 1) {
        for (let tick = 0; tick < 8; tick += 1) {
          const stats = await responder.pollOnce();
          if (stats.answered === 0) break;
          const historySnap = (await bus.transportFor(hostPeer).relayHistory({ with: coordinatorPeer, limit: 100, lane: 'ask-context' })).messages ?? [];
          for (const idx of [...pendingT2]) {
            const ask = buildAskEnvelope(reqsT2[idx]!);
            if (
              reduceAnswerMessages(historySnap, {
                trustedPeer: coordinatorPeer,
                requestId: ask.requestId,
                job: ask.job,
                worker: ask.worker,
                targetRevision: ask.targetRevision,
                expectedAskDigest: ask.askDigest,
              }) !== null
            ) {
              const res = await makeLookup()(reqsT2[idx]!);
              assertExactSixFieldSuccess(res, expectedT2.get(reqsT2[idx]!.worker)!);
              pendingT2.delete(idx);
            }
          }
        }
        if (pendingT2.size > 0) {
          const batch = [...pendingT2].slice(0, 20);
          await Promise.all(batch.map((idx) => makeLookup()(reqsT2[idx]!)));
        }
      }
      expect(pendingT2.size).toBe(0);
    });
  });

  describe('7. larger immutable coordinator index & $0 zero-LLM usefulness suite (36 labeled cases)', () => {
    test('beats smaller static packet, achieves 100% precision (forward & reversed order, incl. same-source ties) and >=90% exact match at $0 LLM cost', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs: number = CONTRACT_FIXTURE.clock.nowMs;
      const job = 'job-bench-1';
      const targetRevision = sha256Hex('synthetic-bench-packet:v1');

      const staticPacketSources = new Set<string>(['annex-0', 'annex-1', 'annex-2', 'annex-3']);
      const topics = [
        ['invoicing', 'net30', 'settlement'],
        ['freight', 'customs', 'brokerage'],
        ['warranty', 'rma', 'hardware'],
        ['uptime', 'incident', 'pager'],
        ['retention', 'backup', 'archive'],
        ['onboarding', 'badge', 'access'],
        ['travel', 'perdiem', 'receipt'],
        ['procurement', 'vendor', 'approval'],
        ['encryption', 'keywrap', 'rotation'],
        ['licensing', 'seat', 'renewal'],
        ['audit', 'ledger', 'reconcile'],
        ['refund', 'chargeback', 'dispute'],
        ['maintenance', 'window', 'sunday'],
        ['shipping', 'coldchain', 'insulated'],
        ['support', 'triage', 'escalation'],
        ['billing', 'proration', 'upgrade'],
        ['inventory', 'reorder', 'warehouse'],
        ['packaging', 'pallet', 'label'],
        ['compliance', 'export', 'tariff'],
        ['training', 'sandbox', 'voucher'],
        ['metering', 'overage', 'quota'],
        ['hosting', 'failover', 'region'],
        ['telemetry', 'sampling', 'syslog'],
        ['dispatch', 'courier', 'manifest'],
      ] as const;

      const index: ExcerptEntry[] = [];
      interface LabeledCase {
        id: string;
        req: LookupRequest;
        expectedSource: string | null;
        inStaticPacket: boolean;
      }
      const cases: LabeledCase[] = [];

      topics.forEach(([tA, tB, tC], i) => {
        const source = `annex-${i}`;
        const text = `Acme-Example policy ${source}: ${tA} ${tB} ${tC} rule requires verification code V${i} within ${i + 2} business days.`;
        index.push({
          job,
          targetRevision,
          scope: 'public',
          source,
          revision: sha256Hex(text),
          text,
          keywords: [tA, tB, tC],
        });
        cases.push({
          id: `answerable-${i}`,
          req: {
            job,
            worker: 'worker-bench',
            revision: targetRevision,
            requestId: `req-a-${i}`,
            question: `What is the Acme-Example ${tA} ${tB} ${tC} rule?`,
            reason: `Need ${tA} ${tB} clause`,
            expires: nowMs + 60_000,
          },
          expectedSource: source,
          inStaticPacket: staticPacketSources.has(source),
        });
      });

      const privText = 'Private vault obsidian sapphire secret procedure.';
      index.push({ job, targetRevision, scope: 'private', source: 'priv-vault', revision: sha256Hex(privText), text: privText, keywords: ['vault', 'obsidian', 'sapphire'] });
      const otherJobText = 'Widget-Co cobalt titanium procedure for job-other.';
      index.push({ job: 'job-other', targetRevision, scope: 'public', source: 'other-job', revision: sha256Hex(otherJobText), text: otherJobText, keywords: ['cobalt', 'titanium'] });
      const staleText = 'Old amber quartz procedure at stale revision.';
      index.push({ job, targetRevision: sha256Hex('old-rev'), scope: 'public', source: 'stale-rev', revision: sha256Hex(staleText), text: staleText, keywords: ['amber', 'quartz'] });
      index.push({ job, targetRevision, scope: 'public', source: 'bad-hash', revision: sha256Hex('mismatch'), text: 'Emerald garnet tampered procedure.', keywords: ['emerald', 'garnet'] });
      const bigText = 'Topaz zircon ' + 'Z'.repeat(4090);
      index.push({ job, targetRevision, scope: 'public', source: 'too-big', revision: sha256Hex(bigText), text: bigText, keywords: ['topaz', 'zircon'] });

      const negQuestions: Array<[string, string]> = [
        ['neg-missing', 'What is the Acme-Example submarine periscope depth rule?'],
        ['neg-private', 'What is the vault obsidian sapphire procedure?'],
        ['neg-wrong-job', 'What is the cobalt titanium procedure?'],
        ['neg-stale-rev', 'What is the amber quartz procedure?'],
        ['neg-bad-hash', 'What is the emerald garnet procedure?'],
        ['neg-oversize', 'What is the topaz zircon procedure?'],
      ];
      negQuestions.forEach(([id, question], i) => {
        cases.push({
          id,
          req: { job, worker: 'worker-bench', revision: targetRevision, requestId: `req-n-${i}`, question, reason: 'Negative control', expires: nowMs + 60_000 },
          expectedSource: null,
          inStaticPacket: false,
        });
      });

      for (let t = 0; t < 6; t += 1) {
        const kw = `tiebreak${t}`;
        const srcA = t < 3 ? `same-source-${t}` : `tie-source-a-${t}`;
        const srcB = t < 3 ? `same-source-${t}` : `tie-source-b-${t}`;
        const txtA = `Acme-Example ${kw} gamma delta option alpha for policy set ${t}.`;
        const txtB = `Acme-Example ${kw} gamma delta option bravo for policy set ${t}.`;
        index.push({ job, targetRevision, scope: 'public', source: srcA, revision: sha256Hex(txtA), text: txtA, keywords: [kw, 'gamma', 'delta'] });
        index.push({ job, targetRevision, scope: 'public', source: srcB, revision: sha256Hex(txtB), text: txtB, keywords: [kw, 'gamma', 'delta'] });
        cases.push({
          id: `tie-${t}`,
          req: {
            job,
            worker: 'worker-bench',
            revision: targetRevision,
            requestId: `req-t-${t}`,
            question: `Which ${kw} gamma delta option applies?`,
            reason: 'Ambiguous tie check',
            expires: nowMs + 60_000,
          },
          expectedSource: null,
          inStaticPacket: false,
        });
      }

      expect(cases.length).toBe(36);
      const reversedIndex = [...index].reverse();

      let staticAnswered = 0;
      let localExact = 0;
      let relayExact = 0;
      let falsePositives = 0;
      let coordinatorOnlyWins = 0;

      for (const c of cases) {
        const localFwd = lookupFromApprovedIndex(index, c.req);
        const localRev = lookupFromApprovedIndex(reversedIndex, c.req);
        expect(localFwd).toEqual(localRev);

        const bus = createFakeRelayBus();
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: index,
          now: () => nowMs,
        });
        const lookup = createAskContextLookup({
          transport: bus.transportFor(hostPeer),
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 50,
          initialPollMs: 1,
          now: () => nowMs,
          sleep: async () => {
            await responder.pollOnce();
          },
        });
        const relayRes = await lookup(c.req);
        expect(relayRes).toEqual(localFwd);

        if (c.expectedSource !== null) {
          if (c.inStaticPacket) staticAnswered += 1;
          if (isLookupSuccess(localFwd) && localFwd.source !== c.expectedSource) falsePositives += 1;
          if (isLookupSuccess(relayRes) && relayRes.source !== c.expectedSource) falsePositives += 1;
          if (isLookupSuccess(localFwd) && localFwd.source === c.expectedSource) localExact += 1;
          if (isLookupSuccess(relayRes) && relayRes.source === c.expectedSource) {
            relayExact += 1;
            if (!c.inStaticPacket) coordinatorOnlyWins += 1;
          }
        } else {
          if (isLookupSuccess(localFwd) || isLookupSuccess(relayRes)) falsePositives += 1;
          expect(localFwd).toEqual({ status: 'unavailable' });
          expect(relayRes).toEqual({ status: 'unavailable' });
        }
      }

      expect(falsePositives).toBe(0);
      expect(localExact).toBe(relayExact);
      expect(relayExact / 24).toBeGreaterThanOrEqual(0.9);
      expect(coordinatorOnlyWins).toBeGreaterThan(0);
      expect(relayExact).toBeGreaterThan(staticAnswered);
    });

    test('review regressions: conflict sticky after expiry, sleep not cut by callTimeoutMs, rejected/masked sends, per-source scoring, overlapping pollOnce, throwing policy', async () => {
      const hostPeer = 'host-peer';
      const coordinatorPeer = 'coord-peer';
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;

      // 1) Recorded conflict stays honored even after one conflicting ask expires (group.size drops from 2 -> 1)
      {
        let nowMs = 1_797_100_000_000;
        const bus = createFakeRelayBus();
        const askShort = buildAskEnvelope({ ...baseReq, requestId: 'req-conflict-exp', question: 'Question A', expires: nowMs + 10 });
        const askLong = buildAskEnvelope({ ...baseReq, requestId: 'req-conflict-exp', question: 'Question B', expires: nowMs + 1000 });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askShort), thread_id: null, created_at: null });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askLong), thread_id: null, created_at: null });
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });
        const p1 = await responder.pollOnce();
        expect(p1.conflicts).toBe(1);
        expect(p1.answered).toBe(1);
        // Advance past short ask expiry -> only long ask remains live; prior conflict MUST remain honored (0 new answers)
        nowMs += 12;
        const p2 = await responder.pollOnce();
        expect(p2.answered).toBe(0);
        expect(bus.sends.filter((s) => s.sender === coordinatorPeer).length).toBe(1);
      }

      // 2) Transport callTimeoutMs < initialPollMs must NOT abort backoff sleep before polling
      {
        const bus = createFakeRelayBus();
        const req: LookupRequest = { ...baseReq, requestId: 'req-short-call-timeout', expires: Date.now() + 5000 };
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        });
        const hostBase = bus.transportFor(hostPeer);
        const lookup = createAskContextLookup({
          transport: {
            async relaySend(args, opts) {
              const res = await hostBase.relaySend(args, opts);
              await responder.pollOnce();
              return res;
            },
            relayHistory(args, opts) {
              return hostBase.relayHistory(args, opts);
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 800,
          callTimeoutMs: 40,
          initialPollMs: 80,
          maxPollMs: 120,
          maxPollsPerCall: 3,
        });
        const res = await lookup(req);
        expect(isLookupSuccess(res)).toBe(true);
        if (isLookupSuccess(res)) {
          expect(res.source).toBe(CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult.source);
        }
      }

      // 3) Responder counts explicit non-delivery ({ withheld: true, delivered_whole: false }) as error, not answered
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const ask = buildAskEnvelope({ ...baseReq, requestId: 'req-withheld-resp', expires: nowMs + 60_000 });
        const responder = createAskContextResponder({
          transport: {
            async relayHistory() {
              return { messages: [{ id: 'a1', from: hostPeer, text: JSON.stringify(ask), thread_id: null, created_at: null }] };
            },
            async relaySend() {
              return { ok: true, withheld: true, delivered_whole: false };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });
        const stats = await responder.pollOnce();
        expect(stats.answered).toBe(0);
        expect(stats.errors).toBe(1);
      }

      // 4) Responder stops re-answering when relay masks an excerpt and sends compact unavailable fallback once
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const ask = buildAskEnvelope({ ...baseReq, requestId: 'req-masked-resp', expires: nowMs + 60_000 });
        const history: RelayHistoryMessage[] = [
          { id: 'a1', from: hostPeer, text: JSON.stringify(ask), thread_id: null, created_at: null },
        ];
        const sentTexts: string[] = [];
        const responder = createAskContextResponder({
          transport: {
            async relayHistory() {
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              sentTexts.push(text);
              const parsed = JSON.parse(text);
              if (parsed.status === 'answered') {
                const mutated = JSON.stringify({ ...parsed, text: parsed.text.replace(/./, '*') });
                history.push({ id: 'm-' + sentTexts.length, from: coordinatorPeer, text: mutated, thread_id: null, created_at: null });
                return { ok: true, credentials_masked: true };
              }
              history.push({ id: 'm-' + sentTexts.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
              return { ok: true };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });
        const p1 = await responder.pollOnce();
        expect(p1.answered).toBe(1);
        expect(sentTexts.length).toBe(2);
        expect(JSON.parse(sentTexts[1]).status).toBe('unavailable');
        // Second poll sees self-authored answer in history and sends 0 additional messages
        const p2 = await responder.pollOnce();
        expect(p2.answered).toBe(0);
        expect(sentTexts.length).toBe(2);
      }

      // 5) Lookup fails closed with unavailable immediately when relay masks or withholds the ask
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        for (const sendRes of [{ ok: true, credentials_masked: true }, { ok: true, withheld: true }]) {
          let polls = 0;
          const lookup = createAskContextLookup({
            transport: {
              async relayHistory() {
                polls++;
                return { messages: [] };
              },
              async relaySend() {
                return sendRes;
              },
            },
            coordinatorPeer,
            selfPeer: hostPeer,
            waitBudgetMs: 500,
            maxPollsPerCall: 5,
            now: () => nowMs,
          });
          expect(await lookup({ ...baseReq, expires: nowMs + 60_000 })).toEqual({ status: 'unavailable' });
          expect(polls).toBe(1);
        }
      }

      // 6) Identical excerpt text across two sources scores each source separately (no wrong-state citation)
      {
        const sharedText = 'Standard return window is 30 calendar days from delivery with original receipt.';
        const sharedHash = sha256Hex(sharedText);
        const dupIndex: ExcerptEntry[] = [
          {
            job: 'job-returns',
            targetRevision: 'rev-r1',
            revision: sharedHash,
            scope: 'public',
            source: 'alaska/return-policy.md',
            text: sharedText,
          },
          {
            job: 'job-returns',
            targetRevision: 'rev-r1',
            revision: sharedHash,
            scope: 'public',
            source: 'florida/return-policy.md',
            text: sharedText,
          },
        ];
        const flReq: LookupRequest = {
          job: 'job-returns',
          worker: 'worker-1',
          revision: 'rev-r1',
          requestId: 'req-fl',
          question: 'What is the Florida return policy window?',
          reason: 'Verify Florida return rules',
          expires: CONTRACT_FIXTURE.expiresMs,
        };
        const fwd = lookupFromApprovedIndex(dupIndex, flReq);
        const rev = lookupFromApprovedIndex([...dupIndex].reverse(), flReq);
        expect(isLookupSuccess(fwd)).toBe(true);
        expect(fwd).toEqual(rev);
        if (isLookupSuccess(fwd)) {
          expect(fwd.source).toBe('florida/return-policy.md');
        }
      }

      // 7) Overlapping pollOnce() calls on a 2-ask batch [A, B] serialize and never duplicate B ([A, B], not [A, B, B])
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const askA = buildAskEnvelope({ ...baseReq, requestId: 'req-overlap-A', expires: nowMs + 60_000 });
        const askB = buildAskEnvelope({ ...baseReq, requestId: 'req-overlap-B', expires: nowMs + 60_001 });
        const history: RelayHistoryMessage[] = [
          { id: 'a1', from: hostPeer, text: JSON.stringify(askA), thread_id: null, created_at: null },
          { id: 'a2', from: hostPeer, text: JSON.stringify(askB), thread_id: null, created_at: null },
        ];
        const gateA = makeControlledPromise<RelaySendResult>();
        const sentIds: string[] = [];
        const responder = createAskContextResponder({
          transport: {
            async relayHistory() {
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              const parsed = JSON.parse(text);
              sentIds.push(parsed.requestId);
              if (sentIds.length === 1) await gateA.promise;
              history.push({ id: 'm-' + sentIds.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
              return { ok: true, id: 'm-' + sentIds.length };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });
        const p1 = responder.pollOnce();
        const p2 = responder.pollOnce();
        await Promise.resolve();
        await Promise.resolve();
        gateA.resolve({ ok: true, id: 'm-1' });
        const [s1, s2] = await Promise.all([p1, p2]);
        expect(sentIds).toEqual([askA.requestId, askB.requestId]);
        expect(s1.answered + s2.answered).toBe(2);
      }

      // 7b) Duplicate copies of an excerpt under extra sources do not depress IDF and flip a correct winner
      {
        const flText = 'Return policy is 60 days for all standard orders.';
        const akText = 'Return window is 90 days for remote orders.';
        const flHash = sha256Hex(flText);
        const akHash = sha256Hex(akText);
        const idx: ExcerptEntry[] = [
          { job: 'job-dup-idf', targetRevision: 'rev-1', revision: flHash, scope: 'public', source: 'florida/policy.md', text: flText },
          { job: 'job-dup-idf', targetRevision: 'rev-1', revision: akHash, scope: 'public', source: 'alaska/window.md', text: akText },
          ...Array.from({ length: 9 }, (_, i) => ({
            job: 'job-dup-idf',
            targetRevision: 'rev-1',
            revision: flHash,
            scope: 'public' as const,
            source: `florida/copy${i}.md`,
            text: flText,
          })),
        ];
        const req: LookupRequest = {
          job: 'job-dup-idf',
          worker: 'w1',
          revision: 'rev-1',
          requestId: 'req-dup-idf',
          question: 'What is the Florida return policy window?',
          reason: 'Florida return policy.',
          expires: CONTRACT_FIXTURE.expiresMs,
        };
        const res = lookupFromApprovedIndex(idx, req);
        expect(isLookupSuccess(res)).toBe(true);
        if (isLookupSuccess(res)) {
          expect(res.text).toBe(flText);
        }
      }

      // 7c) Withheld excerpt sends compact unavailable fallback (within maxResponsesPerPoll cap) so worker resolves instead of looping
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const ask = buildAskEnvelope({ ...baseReq, requestId: 'req-withheld-fallback', expires: nowMs + 60_000 });
        const history: RelayHistoryMessage[] = [
          { id: 'a1', from: hostPeer, text: JSON.stringify(ask), thread_id: null, created_at: null },
        ];
        const sentStatuses: string[] = [];
        const responder = createAskContextResponder({
          transport: {
            async relayHistory() {
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              const parsed = JSON.parse(text);
              sentStatuses.push(parsed.status);
              if (parsed.status === 'answered') return { ok: true, withheld: true };
              history.push({ id: 'm-fb', from: coordinatorPeer, text, thread_id: null, created_at: null });
              return { ok: true, id: 'm-fb' };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          maxResponsesPerPoll: 2,
          now: () => nowMs,
        });
        const p1 = await responder.pollOnce();
        expect(p1.answered).toBe(1);
        expect(sentStatuses).toEqual(['answered', 'unavailable']);
        const p2 = await responder.pollOnce();
        expect(p2.answered).toBe(0);
        expect(sentStatuses.length).toBe(2);

        // And with maxResponsesPerPoll: 1, total transport sends never exceed 1
        const cappedSent: string[] = [];
        const cappedResponder = createAskContextResponder({
          transport: {
            async relayHistory() {
              return { messages: [{ id: 'a1', from: hostPeer, text: JSON.stringify(ask), thread_id: null, created_at: null }] };
            },
            async relaySend({ text }) {
              cappedSent.push(JSON.parse(text).status);
              return { ok: true, credentials_masked: true };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          maxResponsesPerPoll: 1,
          now: () => nowMs,
        });
        const cappedStats = await cappedResponder.pollOnce();
        expect(cappedSent).toEqual(['answered']);
        expect(cappedStats.errors).toBe(1);
      }

      // 8) Throwing isOutOfScope policy predicate on lookup fails closed as unavailable
      {
        const lookup = createAskContextLookup({
          transport: {
            async relayHistory() {
              throw new Error('should not read history');
            },
            async relaySend() {
              throw new Error('should not send');
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          isOutOfScope() {
            throw new Error('policy boom');
          },
          now: () => CONTRACT_FIXTURE.nowMs,
        });
        expect(await lookup(baseReq)).toEqual({ status: 'unavailable' });
      }

      // 9) Prior self-authored answer + 98 unrelated + changed ask in a 100-message window preserves conflict even after eviction
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const origReq: LookupRequest = { ...CONTRACT_FIXTURE.vectors.turn1Answered.request, expires: nowMs + 60_000 };
        const origAsk = buildAskEnvelope(origReq);
        const origAns = buildAnswerEnvelope(origAsk, CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult);
        const changedReq: LookupRequest = {
          ...origReq,
          question: 'What is the shipping carrier cutoff time and coldchain policy?',
          reason: 'Mutated question reusing requestId after original ask fell out of window',
        };
        const changedAsk = buildAskEnvelope(changedReq);
        const bus = createFakeRelayBus({ maxReturned: 100 });
        // Exactly 100 messages: [origAnswer (msg 1), 98 unrelated (msgs 2..99), changedAsk (msg 100)]
        bus.pushRaw({ from: coordinatorPeer, to: hostPeer, text: JSON.stringify(origAns), thread_id: null, created_at: null });
        for (let i = 0; i < 98; i += 1) {
          bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: `unrelated-chat-${i}`, thread_id: null, created_at: null });
        }
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(changedAsk), thread_id: null, created_at: null });
        expect(bus.messages.length).toBe(100);

        const lookup = createAskContextLookup({
          transport: bus.transportFor(hostPeer),
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 500,
          maxPollsPerCall: 0,
          now: () => nowMs,
        });
        // Before poll: lookup sees origAns with mismatched askDigest -> conflict
        expect(await lookup(changedReq)).toEqual({ status: 'conflict' });

        // Responder polls: detects prior self-authored answer digest differs from changedAsk -> sends conflict (evicting origAns!)
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });
        const poll1 = await responder.pollOnce();
        expect(poll1.conflicts).toBe(1);
        expect(poll1.answered).toBe(1);
        expect(bus.messages.length).toBe(101); // origAns is now evicted from the 100-message window!

        // After poll (with origAns evicted): BOTH changedReq AND origReq still resolve to conflict (never success!)
        expect(await lookup(changedReq)).toEqual({ status: 'conflict' });
        expect(await lookup(origReq)).toEqual({ status: 'conflict' });
        // Next poll sees conflict answer and sends 0 additional messages
        const poll2 = await responder.pollOnce();
        expect(poll2.answered).toBe(0);
      }

      // 10) maxResponsesPerPoll = 1 guarantees progress after withheld/masked excerpt without starving ask B or exceeding cap
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const askA = buildAskEnvelope({ ...baseReq, requestId: 'req-cap1-A', expires: nowMs + 60_000 });
        const askB = buildAskEnvelope({ ...baseReq, requestId: 'req-cap1-B', expires: nowMs + 60_001 });
        for (const rejectPayload of [{ ok: true, withheld: true }, { ok: true, credentials_masked: true }]) {
          const history: RelayHistoryMessage[] = [
            { id: 'a1', from: hostPeer, text: JSON.stringify(askA), thread_id: null, created_at: null },
            { id: 'a2', from: hostPeer, text: JSON.stringify(askB), thread_id: null, created_at: null },
          ];
          const sendsPerPoll: Array<Array<{ reqId: string; status: string }>> = [];
          let currentBatch: Array<{ reqId: string; status: string }> = [];
          const responder = createAskContextResponder({
            transport: {
              async relayHistory() {
                return { messages: [...history] };
              },
              async relaySend({ text }) {
                const parsed = JSON.parse(text);
                currentBatch.push({ reqId: parsed.requestId, status: parsed.status });
                if (parsed.requestId === askA.requestId && parsed.status === 'answered') {
                  return rejectPayload;
                }
                history.push({ id: 'm-' + history.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
                return { ok: true, id: 'm-' + history.length };
              },
            },
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            maxResponsesPerPoll: 1,
            now: () => nowMs,
          });
          // Poll 1: attempts A excerpt -> rejected/masked (1 send, errors=1, answered=0)
          currentBatch = [];
          const s1 = await responder.pollOnce();
          sendsPerPoll.push(currentBatch);
          expect(currentBatch.length).toBe(1);
          expect(s1.errors).toBe(1);
          expect(s1.answered).toBe(0);
          // Poll 2: sends compact unavailable fallback for A (1 send, answered=1, errors=0)
          currentBatch = [];
          const s2 = await responder.pollOnce();
          sendsPerPoll.push(currentBatch);
          expect(currentBatch).toEqual([{ reqId: askA.requestId, status: 'unavailable' }]);
          expect(s2.answered).toBe(1);
          expect(s2.errors).toBe(0);
          // Poll 3: A is answered in history -> advances to B and sends B's excerpt (1 send, answered=1)
          currentBatch = [];
          const s3 = await responder.pollOnce();
          sendsPerPoll.push(currentBatch);
          expect(currentBatch).toEqual([{ reqId: askB.requestId, status: 'answered' }]);
          expect(s3.answered).toBe(1);
          expect(s3.errors).toBe(0);
          expect(sendsPerPoll.every((b) => b.length <= 1)).toBe(true);
        }

        // Expired pending fallback is pruned cleanly on the next poll without sending for A
        let clock = nowMs;
        const askExpA = buildAskEnvelope({ ...baseReq, requestId: 'req-cap1-expA', expires: clock + 50 });
        const askLiveB = buildAskEnvelope({ ...baseReq, requestId: 'req-cap1-liveB', expires: clock + 60_000 });
        const expHist: RelayHistoryMessage[] = [
          { id: 'e1', from: hostPeer, text: JSON.stringify(askExpA), thread_id: null, created_at: null },
          { id: 'e2', from: hostPeer, text: JSON.stringify(askLiveB), thread_id: null, created_at: null },
        ];
        const sentReqs: string[] = [];
        const expResp = createAskContextResponder({
          transport: {
            async relayHistory() {
              return { messages: [...expHist] };
            },
            async relaySend({ text }) {
              const parsed = JSON.parse(text);
              sentReqs.push(`${parsed.requestId}:${parsed.status}`);
              if (parsed.requestId === askExpA.requestId) return { ok: true, withheld: true };
              expHist.push({ id: 'm-b', from: coordinatorPeer, text, thread_id: null, created_at: null });
              return { ok: true, id: 'm-b' };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          maxResponsesPerPoll: 1,
          now: () => clock,
        });
        await expResp.pollOnce(); // records pending fallback for askExpA
        clock += 50; // askExpA is now exactly expired
        const afterExp = await expResp.pollOnce();
        expect(afterExp.answered).toBe(1);
        expect(sentReqs).toEqual([`${askExpA.requestId}:answered`, `${askLiveB.requestId}:answered`]);
      }

      // 11) Final-invocation abort and exact-deadline guards prevent late relaySend on BOTH lookup and responder
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const liveReq: LookupRequest = { ...baseReq, requestId: 'req-final-guard', expires: nowMs + 100 };

        // 11a) Lookup: caller aborts in microtask right after relayHistory resolves (transport ignores signal) -> 0 relaySend calls
        {
          const ac = new AbortController();
          let sendCalls = 0;
          let sawAborted = false;
          const lookup = createAskContextLookup({
            transport: {
              async relayHistory() {
                queueMicrotask(() => ac.abort(new Error('microtask-abort')));
                return { messages: [] };
              },
              relaySend(_args, opts) {
                sendCalls++;
                if (opts?.signal?.aborted) sawAborted = true;
                return new Promise(() => {});
              },
            },
            coordinatorPeer,
            selfPeer: hostPeer,
            waitBudgetMs: 500,
            now: () => nowMs,
          });
          expect(await lookup(liveReq, { signal: ac.signal })).toEqual({ status: 'pending' });
          expect(sendCalls).toBe(0);
          expect(sawAborted).toBe(false);
        }

        // 11b) Lookup: clock reaches exact req.expires right at relaySend invocation -> 0 relaySend calls
        {
          let clock = nowMs;
          let sendCalls = 0;
          const lookup = createAskContextLookup({
            transport: {
              async relayHistory() {
                clock = liveReq.expires;
                return { messages: [] };
              },
              relaySend() {
                sendCalls++;
                return new Promise(() => {});
              },
            },
            coordinatorPeer,
            selfPeer: hostPeer,
            waitBudgetMs: 500,
            now: () => clock,
          });
          expect(await lookup(liveReq)).toEqual({ status: 'pending' });
          expect(sendCalls).toBe(0);
        }

        // 11c) Responder: abort in microtask after relayHistory resolves -> 0 relaySend calls
        {
          const ac = new AbortController();
          const ask = buildAskEnvelope(liveReq);
          let sendCalls = 0;
          let sawAborted = false;
          const responder = createAskContextResponder({
            transport: {
              async relayHistory() {
                queueMicrotask(() => ac.abort(new Error('resp-microtask-abort')));
                return { messages: [{ id: 'a1', from: hostPeer, text: JSON.stringify(ask), thread_id: null, created_at: null }] };
              },
              relaySend(_args, opts) {
                sendCalls++;
                if (opts?.signal?.aborted) sawAborted = true;
                return new Promise(() => {});
              },
            },
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            now: () => nowMs,
          });
          const stats = await responder.pollOnce({ signal: ac.signal });
          expect(stats.answered).toBe(0);
          expect(sendCalls).toBe(0);
          expect(sawAborted).toBe(false);
        }

        // 11d) Responder: clock reaches exact ask.expires right before relaySend -> 0 relaySend calls (no late send!)
        {
          const ask = buildAskEnvelope(liveReq);
          let calls = 0;
          let sendCalls = 0;
          const responder = createAskContextResponder({
            transport: {
              async relayHistory() {
                return { messages: [{ id: 'a1', from: hostPeer, text: JSON.stringify(ask), thread_id: null, created_at: null }] };
              },
              relaySend() {
                sendCalls++;
                return new Promise(() => {});
              },
            },
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            // Ticks to exact ask.expires right after history + collectAsks + pre-loop checks, right at relay.send invocation
            now: () => (++calls >= 4 ? liveReq.expires : nowMs),
          });
          const stats = await responder.pollOnce();
          expect(stats.answered).toBe(0);
          expect(sendCalls).toBe(0);
        }
      }

    });

    test('P4 #1 fairness: persistent rejected or thrown reply for A must not starve untried peer B within cap', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        // Pick asks with identical deadlines sorted deterministically by wire requestId
        const cand1 = buildAskEnvelope({ ...baseReq, requestId: 'req-fair-1', expires: nowMs + 60_000 });
        const cand2 = buildAskEnvelope({ ...baseReq, requestId: 'req-fair-2', expires: nowMs + 60_000 });
        const cand3 = buildAskEnvelope({ ...baseReq, requestId: 'req-fair-3', expires: nowMs + 60_000 });
        const [askA, askB, askC] = [cand1, cand2, cand3].sort((x, y) => x.requestId.localeCompare(y.requestId));

        // 12a) maxResponsesPerPoll = 1 with persistent ok:false on A -> Poll 1 tries A, Poll 2 serves untried B, Poll 3 retries A & recovers
        {
          let failA = true;
          const history: RelayHistoryMessage[] = [
            { id: 'h1', from: hostPeer, text: JSON.stringify(askA), thread_id: null, created_at: null },
            { id: 'h2', from: hostPeer, text: JSON.stringify(askB), thread_id: null, created_at: null },
          ];
          const attempted: string[] = [];
          const responder = createAskContextResponder({
            transport: {
              async relayHistory() {
                return { messages: [...history] };
              },
              async relaySend({ text }) {
                const parsed = JSON.parse(text);
                attempted.push(parsed.requestId);
                if (parsed.requestId === askA.requestId && failA) {
                  return { ok: false };
                }
                history.push({ id: 'ans-' + history.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
                return { ok: true, id: 'ans-' + history.length };
              },
            },
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            maxResponsesPerPoll: 1,
            now: () => nowMs,
          });

          const p1 = await responder.pollOnce();
          expect(p1.errors).toBe(1);
          expect(p1.answered).toBe(0);

          const p2 = await responder.pollOnce();
          expect(p2.answered).toBe(1);
          expect(p2.errors).toBe(0);

          // Poll 3: B is answered -> retries A (still failing), cap <= 1
          const p3 = await responder.pollOnce();
          expect(p3.errors).toBe(1);
          expect(p3.answered).toBe(0);

          // Poll 4: A recovers -> answered cleanly
          failA = false;
          const p4 = await responder.pollOnce();
          expect(p4.answered).toBe(1);
          expect(p4.errors).toBe(0);
          expect(attempted).toEqual([askA.requestId, askB.requestId, askA.requestId, askA.requestId]);
        }

        // 12b) maxResponsesPerPoll = 1 with thrown send on A & B -> round-robin A, B, A, B while newly arriving untried C jumps ahead
        {
          const history: RelayHistoryMessage[] = [
            { id: 't1', from: hostPeer, text: JSON.stringify(askA), thread_id: null, created_at: null },
            { id: 't2', from: hostPeer, text: JSON.stringify(askB), thread_id: null, created_at: null },
          ];
          const attempted: string[] = [];
          const responder = createAskContextResponder({
            transport: {
              async relayHistory() {
                return { messages: [...history] };
              },
              async relaySend({ text }) {
                const parsed = JSON.parse(text);
                attempted.push(parsed.requestId);
                if (parsed.requestId === askA.requestId || parsed.requestId === askB.requestId) {
                  throw new Error('transient-send-failure');
                }
                history.push({ id: 'ans-' + history.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
                return { ok: true, id: 'ans-' + history.length };
              },
            },
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            maxResponsesPerPoll: 1,
            now: () => nowMs,
          });

          expect((await responder.pollOnce()).errors).toBe(1); // tries A
          expect((await responder.pollOnce()).errors).toBe(1); // tries B (untried)
          expect((await responder.pollOnce()).errors).toBe(1); // round-robins back to oldest-failed A
          // Now C arrives -> untried C must jump ahead of both failing peers A & B!
          history.push({ id: 't3', from: hostPeer, text: JSON.stringify(askC), thread_id: null, created_at: null });
          const pC = await responder.pollOnce();
          expect(pC.answered).toBe(1);
          expect(pC.errors).toBe(0);
          // Next poll resumes oldest-failed B
          expect((await responder.pollOnce()).errors).toBe(1);
          expect(attempted).toEqual([askA.requestId, askB.requestId, askA.requestId, askC.requestId, askB.requestId]);
        }

        // 12c) maxResponsesPerPoll = 2 with 2 failing asks A & B ahead of healthy C -> Poll 2 serves C first within cap
        {
          const history: RelayHistoryMessage[] = [
            { id: 'm1', from: hostPeer, text: JSON.stringify(askA), thread_id: null, created_at: null },
            { id: 'm2', from: hostPeer, text: JSON.stringify(askB), thread_id: null, created_at: null },
            { id: 'm3', from: hostPeer, text: JSON.stringify(askC), thread_id: null, created_at: null },
          ];
          const batches: string[][] = [];
          let current: string[] = [];
          const responder = createAskContextResponder({
            transport: {
              async relayHistory() {
                return { messages: [...history] };
              },
              async relaySend({ text }) {
                const parsed = JSON.parse(text);
                current.push(parsed.requestId);
                if (parsed.requestId !== askC.requestId) return { ok: false };
                history.push({ id: 'ans-' + history.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
                return { ok: true, id: 'ans-' + history.length };
              },
            },
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            maxResponsesPerPoll: 2,
            now: () => nowMs,
          });

          current = [];
          const r1 = await responder.pollOnce();
          batches.push(current);
          expect(r1.errors).toBe(2);
          expect(r1.answered).toBe(0);

          current = [];
          const r2 = await responder.pollOnce();
          batches.push(current);
          expect(r2.answered).toBe(1);
          expect(r2.errors).toBe(1);
          expect(batches[0]).toEqual([askA.requestId, askB.requestId]);
          expect(batches[1]).toEqual([askC.requestId, askA.requestId]);
          expect(batches.every((b) => b.length <= 2)).toBe(true);
        }
      }

    });

    test('P4 #2 fallback persistence: thrown/timed-out compact unavailable remembers fallback without retrying answered', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const askA = buildAskEnvelope({ ...baseReq, requestId: 'req-fb-throw-A', expires: nowMs + 60_000 });
        const askB = buildAskEnvelope({ ...baseReq, requestId: 'req-fb-throw-B', expires: nowMs + 60_001 });
        for (const trigger of [{ ok: true, withheld: true }, { ok: true, credentials_masked: true }, { ok: true, delivered_whole: false }]) {
          const history: RelayHistoryMessage[] = [
            { id: 'f1', from: hostPeer, text: JSON.stringify(askA), thread_id: null, created_at: null },
            { id: 'f2', from: hostPeer, text: JSON.stringify(askB), thread_id: null, created_at: null },
          ];
          const log: string[] = [];
          let throwFallbackOnce = true;
          const responder = createAskContextResponder({
            transport: {
              async relayHistory() {
                return { messages: [...history] };
              },
              async relaySend({ text }) {
                const parsed = JSON.parse(text);
                log.push(parsed.requestId + ':' + parsed.status);
                if (parsed.requestId === askA.requestId && parsed.status === 'answered') {
                  return trigger;
                }
                if (parsed.requestId === askA.requestId && parsed.status === 'unavailable' && throwFallbackOnce) {
                  throwFallbackOnce = false;
                  throw new Error('fallback-send-timeout');
                }
                history.push({ id: 'fb-' + history.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
                return { ok: true, id: 'fb-' + history.length };
              },
            },
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            maxResponsesPerPoll: 2,
            now: () => nowMs,
          });

          // Poll 1: A sends excerpt (withheld/masked/partial, attempt 1) -> tries compact unavailable (attempt 2) -> throws!
          const p1 = await responder.pollOnce();
          expect(p1.errors).toBe(1);
          expect(p1.answered).toBe(0);

          // Poll 2: Untried B runs first (attempt 1, answered), then A retries compact unavailable directly (attempt 2, answered) — NEVER retries answered!
          const p2 = await responder.pollOnce();
          expect(p2.answered).toBe(2);
          expect(p2.errors).toBe(0);
          expect(log).toEqual([
            askA.requestId + ':answered',
            askA.requestId + ':unavailable',
            askB.requestId + ':answered',
            askA.requestId + ':unavailable',
          ]);

          // Poll 3: both settled in history -> 0 sends
          const p3 = await responder.pollOnce();
          expect(p3.answered).toBe(0);
          expect(p3.errors).toBe(0);
          expect(log.length).toBe(4);
        }

        // If the thrown fallback actually landed on the broker, history reconciliation clears pending fallback with 0 extra sends
        {
          const history: RelayHistoryMessage[] = [
            { id: 'fr1', from: hostPeer, text: JSON.stringify(askA), thread_id: null, created_at: null },
          ];
          const log: string[] = [];
          const responder = createAskContextResponder({
            transport: {
              async relayHistory() {
                return { messages: [...history] };
              },
              async relaySend({ text }) {
                const parsed = JSON.parse(text);
                log.push(parsed.requestId + ':' + parsed.status);
                if (parsed.status === 'answered') return { ok: true, withheld: true };
                // Broker persisted the fallback before client-side timeout threw
                history.push({ id: 'fr-ans', from: coordinatorPeer, text, thread_id: null, created_at: null });
                throw new Error('client-side-timeout-after-broker-commit');
              },
            },
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            maxResponsesPerPoll: 2,
            now: () => nowMs,
          });
          expect((await responder.pollOnce()).errors).toBe(1);
          const p2 = await responder.pollOnce();
          expect(p2.answered).toBe(0);
          expect(p2.errors).toBe(0);
          expect(log).toEqual([askA.requestId + ':answered', askA.requestId + ':unavailable']);
        }
      }

    });

    test('P4 #3 same-instance coalescing: overlapping identical retries send once while preserving per-caller abort, deadline, limits & conflict', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const sharedReq: LookupRequest = {
          ...CONTRACT_FIXTURE.vectors.turn1Answered.request,
          requestId: 'req-coalesce-1',
          expires: nowMs + 60_000,
        };
        const expectedAnswer = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

        // 14a) Three concurrent identical calls on one lookup instance produce exact 1 initial history read and exact 1 relaySend
        {
          const bus = createFakeRelayBus({ maxReturned: 100 });
          const rawTransport = bus.transportFor(hostPeer);
          const histGate = Promise.withResolvers<void>();
          let initialHistCalls = 0;
          let sendCalls = 0;
          const lookup = createAskContextLookup({
            transport: {
              async relayHistory(args, callOpts) {
                initialHistCalls++;
                if (initialHistCalls === 1) await histGate.promise;
                return rawTransport.relayHistory(args, callOpts);
              },
              async relaySend(args, callOpts) {
                sendCalls++;
                return rawTransport.relaySend(args, callOpts);
              },
            },
            coordinatorPeer,
            selfPeer: hostPeer,
            waitBudgetMs: 2000,
            initialPollMs: 10,
            maxPollMs: 20,
            maxPollsPerCall: 5,
            now: () => nowMs,
          });
          const responder = createAskContextResponder({
            transport: bus.transportFor(coordinatorPeer),
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            now: () => nowMs,
          });

          const p1 = lookup(sharedReq);
          const p2 = lookup(sharedReq);
          const p3 = lookup(sharedReq);
          histGate.resolve();
          // Wait a tick for the single send to land, then responder answers once
          await new Promise((r) => setTimeout(r, 15));
          expect(sendCalls).toBe(1);
          expect((await responder.pollOnce()).answered).toBe(1);

          const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
          expect(r1).toEqual(expectedAnswer);
          expect(r2).toEqual(expectedAnswer);
          expect(r3).toEqual(expectedAnswer);
          expect(sendCalls).toBe(1);
        }

        // 14b) Follower abort returns pending immediately without cancelling leader's transport call
        {
          const bus = createFakeRelayBus({ maxReturned: 100 });
          const rawTransport = bus.transportFor(hostPeer);
          const histGate = Promise.withResolvers<void>();
          let leaderSignalAborted = false;
          let sendCalls = 0;
          const lookup = createAskContextLookup({
            transport: {
              async relayHistory(args, callOpts) {
                if (sendCalls === 0) {
                  await histGate.promise;
                  if (callOpts?.signal?.aborted) leaderSignalAborted = true;
                }
                return rawTransport.relayHistory(args, callOpts);
              },
              async relaySend(args, callOpts) {
                sendCalls++;
                return rawTransport.relaySend(args, callOpts);
              },
            },
            coordinatorPeer,
            selfPeer: hostPeer,
            waitBudgetMs: 2000,
            initialPollMs: 10,
            maxPollMs: 20,
            maxPollsPerCall: 5,
            now: () => nowMs,
          });
          const responder = createAskContextResponder({
            transport: bus.transportFor(coordinatorPeer),
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            now: () => nowMs,
          });

          const followerAc = new AbortController();
          const pLeader = lookup(sharedReq);
          const pFollower = lookup(sharedReq, { signal: followerAc.signal });
          followerAc.abort(new Error('follower-cancelled'));
          expect(await pFollower).toEqual({ status: 'pending' });
          histGate.resolve();
          await new Promise((r) => setTimeout(r, 15));
          expect(leaderSignalAborted).toBe(false);
          expect(sendCalls).toBe(1);
          expect((await responder.pollOnce()).answered).toBe(1);
          expect(await pLeader).toEqual(expectedAnswer);
          expect(sendCalls).toBe(1);
        }

        // 14c) Leader abort returns pending immediately while shared initial flight stays alive for surviving followers (exact 1 hist, 1 send)
        {
          const bus = createFakeRelayBus({ maxReturned: 100 });
          const rawTransport = bus.transportFor(hostPeer);
          const histGate = Promise.withResolvers<void>();
          let histCalls = 0;
          let sendCalls = 0;
          let sharedSignalAborted = false;
          const lookup = createAskContextLookup({
            transport: {
              async relayHistory(args, callOpts) {
                histCalls++;
                if (histCalls === 1) {
                  callOpts?.signal?.addEventListener('abort', () => {
                    sharedSignalAborted = true;
                  }, { once: true });
                  await histGate.promise;
                }
                return rawTransport.relayHistory(args, callOpts);
              },
              async relaySend(args, callOpts) {
                sendCalls++;
                return rawTransport.relaySend(args, callOpts);
              },
            },
            coordinatorPeer,
            selfPeer: hostPeer,
            waitBudgetMs: 2000,
            initialPollMs: 10,
            maxPollMs: 20,
            maxPollsPerCall: 5,
            now: () => nowMs,
          });
          const responder = createAskContextResponder({
            transport: bus.transportFor(coordinatorPeer),
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            now: () => nowMs,
          });

          const leaderAc = new AbortController();
          const pLeader = lookup(sharedReq, { signal: leaderAc.signal });
          const pF1 = lookup(sharedReq);
          const pF2 = lookup(sharedReq);
          leaderAc.abort(new Error('leader-cancel'));
          expect(await pLeader).toEqual({ status: 'pending' });
          expect(sharedSignalAborted).toBe(false);
          histGate.resolve();
          await new Promise((r) => setTimeout(r, 15));
          expect(sendCalls).toBe(1);
          expect((await responder.pollOnce()).answered).toBe(1);
          const [rF1, rF2] = await Promise.all([pF1, pF2]);
          expect(rF1).toEqual(expectedAnswer);
          expect(rF2).toEqual(expectedAnswer);
          expect(sendCalls).toBe(1);
        }

        // 14d) Leader with short expiry does not fail surviving follower; different digests do not coalesce and still detect conflict
        {
          const bus = createFakeRelayBus({ maxReturned: 100 });
          const rawTransport = bus.transportFor(hostPeer);
          let clock = nowMs;
          let histCalls = 0;
          let sendCalls = 0;
          const shortGate = Promise.withResolvers<void>();
          const lookup = createAskContextLookup({
            transport: {
              async relayHistory(args, callOpts) {
                histCalls++;
                if (histCalls === 1) {
                  await shortGate.promise;
                  clock = nowMs + 100; // expires shortReq before leader returns
                }
                return rawTransport.relayHistory(args, callOpts);
              },
              async relaySend(args, callOpts) {
                sendCalls++;
                return rawTransport.relaySend(args, callOpts);
              },
            },
            coordinatorPeer,
            selfPeer: hostPeer,
            waitBudgetMs: 2000,
            initialPollMs: 10,
            maxPollMs: 20,
            maxPollsPerCall: 5,
            now: () => clock,
          });
          const responder = createAskContextResponder({
            transport: bus.transportFor(coordinatorPeer),
            hostPeer,
            selfPeer: coordinatorPeer,
            approvedIndex: CONTRACT_FIXTURE.approvedIndex,
            now: () => clock,
          });

          const shortReq: LookupRequest = { ...sharedReq, requestId: 'req-short-vs-long', expires: nowMs + 50 };
          const longReq: LookupRequest = { ...sharedReq, requestId: 'req-short-vs-long', expires: nowMs + 60_000 };
          const pShort = lookup(shortReq);
          const pLong = lookup(longReq);
          shortGate.resolve();
          expect(await pShort).toEqual({ status: 'pending' });
          await new Promise((r) => setTimeout(r, 15));
          expect(sendCalls).toBe(1);
          expect((await responder.pollOnce()).answered).toBe(1);
          expect(await pLong).toEqual(expectedAnswer);

          // Mutated digest reusing the same requestId is NOT coalesced with longReq and resolves to conflict
          const conflictReq: LookupRequest = { ...longReq, question: 'Different question reusing requestId' };
          expect(await lookup(conflictReq)).toEqual({ status: 'conflict' });
        }

        // 14e) When all overlapping callers abort, underlying transport signal aborts; masked/withheld coalesced send returns unavailable to active callers
        {
          let underlyingAborted = false;
          const lookupAllAbort = createAskContextLookup({
            transport: {
              relayHistory(_args, callOpts) {
                return new Promise((_res, rej) => {
                  callOpts?.signal?.addEventListener('abort', () => {
                    underlyingAborted = true;
                    rej(new Error('transport-aborted'));
                  }, { once: true });
                });
              },
              async relaySend() {
                throw new Error('should not send after abort');
              },
            },
            coordinatorPeer,
            selfPeer: hostPeer,
            waitBudgetMs: 2000,
            now: () => nowMs,
          });
          const ac1 = new AbortController();
          const ac2 = new AbortController();
          const pA = lookupAllAbort(sharedReq, { signal: ac1.signal });
          const pB = lookupAllAbort(sharedReq, { signal: ac2.signal });
          ac1.abort(new Error('cancel-1'));
          ac2.abort(new Error('cancel-2'));
          expect(await Promise.all([pA, pB])).toEqual([{ status: 'pending' }, { status: 'pending' }]);
          expect(underlyingAborted).toBe(true);

          // Masked coalesced send: active leader & active follower both get unavailable; aborted follower gets pending; exact 1 send
          const gate = Promise.withResolvers<void>();
          let maskedSends = 0;
          const lookupMasked = createAskContextLookup({
            transport: {
              async relayHistory() {
                await gate.promise;
                return { messages: [] };
              },
              async relaySend() {
                maskedSends++;
                return { ok: true, credentials_masked: true };
              },
            },
            coordinatorPeer,
            selfPeer: hostPeer,
            waitBudgetMs: 2000,
            now: () => nowMs,
          });
          const cancelLate = new AbortController();
          const m1 = lookupMasked(sharedReq);
          const m2 = lookupMasked(sharedReq);
          const m3 = lookupMasked(sharedReq, { signal: cancelLate.signal });
          cancelLate.abort(new Error('cancel-3'));
          gate.resolve();
          expect(await Promise.all([m1, m2, m3])).toEqual([
            { status: 'unavailable' },
            { status: 'unavailable' },
            { status: 'pending' },
          ]);
          expect(maskedSends).toBe(1);
        }
      }
    });

    test('P5 #1 conflict eviction: detected conflict and prior digest evidence survive history eviction across deferred polls', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const origReq: LookupRequest = { ...CONTRACT_FIXTURE.vectors.turn1Answered.request, requestId: 'req-evict-conf-1', expires: nowMs + 60_000 };
      const origAsk = buildAskEnvelope(origReq);
      const origAns = buildAnswerEnvelope(origAsk, CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult);
      const changedReq: LookupRequest = { ...origReq, question: 'What is the mutated carrier cutoff time?' };
      const changedAsk = buildAskEnvelope(changedReq);
      const earlierReq: LookupRequest = { ...origReq, requestId: 'req-evict-earlier', expires: nowMs + 30_000 };
      const earlierAsk = buildAskEnvelope(earlierReq);

      // 1a) Exact Astra repro: 100 msgs [origAns, earlierAsk, 97 noise, changedAsk], cap=1 -> Poll 1 answers earlierAsk (evicts origAns), Poll 2 MUST emit conflict!
      {
        const bus = createFakeRelayBus({ maxReturned: 100 });
        bus.pushRaw({ from: coordinatorPeer, to: hostPeer, text: JSON.stringify(origAns), thread_id: null, created_at: null });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(earlierAsk), thread_id: null, created_at: null });
        for (let i = 0; i < 97; i += 1) {
          bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: 'noise-' + i, thread_id: null, created_at: null });
        }
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(changedAsk), thread_id: null, created_at: null });
        expect(bus.messages.length).toBe(100);

        const lookup = createAskContextLookup({
          transport: bus.transportFor(hostPeer),
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 250,
          maxPollsPerCall: 0,
          now: () => nowMs,
        });
        expect(await lookup(changedReq)).toEqual({ status: 'conflict' });

        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          maxResponsesPerPoll: 1,
          now: () => nowMs,
        });

        const p1 = await responder.pollOnce();
        expect(p1.answered).toBe(1);
        expect(p1.conflicts).toBe(0);
        // origAns is now evicted from the 100-message window
        expect(bus.messages.length).toBe(101);

        const p2 = await responder.pollOnce();
        expect(p2.answered).toBe(1);
        expect(p2.conflicts).toBe(1);
        const lastAnswer = parseWireEnvelope(bus.messages[bus.messages.length - 1]!.text);
        expect(lastAnswer?.kind).toBe('answer');
        expect(lastAnswer?.requestId).toBe(changedAsk.requestId);
        expect(lastAnswer?.status).toBe('conflict');
        expect(await lookup(changedReq)).toEqual({ status: 'conflict' });
      }

      // 1b) Conflict stays sticky even if the emitted conflict answer is evicted by 100 noise messages before expiry
      {
        const bus = createFakeRelayBus({ maxReturned: 100 });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(origAsk), thread_id: null, created_at: null });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(changedAsk), thread_id: null, created_at: null });
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });
        expect((await responder.pollOnce()).conflicts).toBe(1);
        for (let i = 0; i < 105; i += 1) {
          bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: 'evict-conf-' + i, thread_id: null, created_at: null });
        }
        // Re-submitted changedAsk after conflict answer scrolled out must STILL resolve to conflict, never answered!
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(changedAsk), thread_id: null, created_at: null });
        const pAfter = await responder.pollOnce();
        expect(pAfter.conflicts).toBe(1);
        expect(pAfter.answered).toBe(1);
        const lastAnswer = parseWireEnvelope(bus.messages[bus.messages.length - 1]!.text);
        expect(lastAnswer?.status).toBe('conflict');
      }

      // 1c) Prior answer evicted before changedAsk arrives -> responder still detects digest change and emits conflict
      {
        const bus = createFakeRelayBus({ maxReturned: 100 });
        bus.pushRaw({ from: coordinatorPeer, to: hostPeer, text: JSON.stringify(origAns), thread_id: null, created_at: null });
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });
        await responder.pollOnce(); // observes origAns digest
        for (let i = 0; i < 105; i += 1) {
          bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: 'evict-prior-' + i, thread_id: null, created_at: null });
        }
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(changedAsk), thread_id: null, created_at: null });
        const p2 = await responder.pollOnce();
        expect(p2.conflicts).toBe(1);
        expect(p2.answered).toBe(1);
        const lastAnswer = parseWireEnvelope(bus.messages[bus.messages.length - 1]!.text);
        expect(lastAnswer?.status).toBe('conflict');
      }
    });

    test('P5 #2 confirmed delivery: masked compact replies count as failed, retain fallback state, and never starve peers', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const c1 = buildAskEnvelope({ ...baseReq, requestId: 'req-mask-fb-1', expires: nowMs + 60_000 });
      const c2 = buildAskEnvelope({ ...baseReq, requestId: 'req-mask-fb-2', expires: nowMs + 60_000 });
      const [askA, askB] = [c1, c2].sort((x, y) => (x.requestId < y.requestId ? -1 : 1));

      // 2a) Exact Astra repro: A excerpt masked/withheld + compact fallback returns credentials_masked:true (unmatchable in history), cap=1 -> B served, A never alternates back to excerpt
      {
        const history: RelayHistoryMessage[] = [
          { id: 'm1', from: hostPeer, text: JSON.stringify(askA), thread_id: null, created_at: null },
          { id: 'm2', from: hostPeer, text: JSON.stringify(askB), thread_id: null, created_at: null },
        ];
        const sentLog: string[] = [];
        let maskFallback = true;
        const responder = createAskContextResponder({
          transport: {
            async relayHistory() {
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              const parsed = JSON.parse(text);
              sentLog.push(parsed.requestId + ':' + parsed.status);
              if (parsed.requestId === askA.requestId && parsed.status === 'answered') {
                return { ok: true, credentials_masked: true };
              }
              if (parsed.requestId === askA.requestId && parsed.status === 'unavailable' && maskFallback) {
                // Masked correlator does not match history
                return { ok: true, credentials_masked: true };
              }
              history.push({ id: 'ans-' + history.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
              return { ok: true, id: 'ans-' + history.length };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          maxResponsesPerPoll: 1,
          now: () => nowMs,
        });

        // Poll 1: A excerpt -> credentials_masked (errors=1, answered=0)
        const p1 = await responder.pollOnce();
        expect(p1.errors).toBe(1);
        expect(p1.answered).toBe(0);

        // Poll 2: A compact unavailable -> credentials_masked MUST be rejected (errors=1, answered=0), retaining fallback & deferring A!
        const p2 = await responder.pollOnce();
        expect(p2.errors).toBe(1);
        expect(p2.answered).toBe(0);

        // Poll 3: Untried B MUST run and succeed!
        const p3 = await responder.pollOnce();
        expect(p3.answered).toBe(1);
        expect(p3.errors).toBe(0);

        // Poll 4: A retries compact unavailable (still masked -> errors=1, NEVER retries answered!)
        const p4 = await responder.pollOnce();
        expect(p4.errors).toBe(1);
        expect(p4.answered).toBe(0);

        // Poll 5: masking clears -> A compact unavailable succeeds!
        maskFallback = false;
        const p5 = await responder.pollOnce();
        expect(p5.answered).toBe(1);
        expect(p5.errors).toBe(0);

        expect(sentLog).toEqual([
          askA.requestId + ':answered',
          askA.requestId + ':unavailable',
          askB.requestId + ':answered',
          askA.requestId + ':unavailable',
          askA.requestId + ':unavailable',
        ]);
      }

      // 2b) Direct non-excerpt compact answer (out_of_scope) returning credentials_masked:true counts as error and defers behind B
      {
        const history: RelayHistoryMessage[] = [
          { id: 'o1', from: hostPeer, text: JSON.stringify(askA), thread_id: null, created_at: null },
          { id: 'o2', from: hostPeer, text: JSON.stringify(askB), thread_id: null, created_at: null },
        ];
        const sentLog: string[] = [];
        const responder = createAskContextResponder({
          transport: {
            async relayHistory() {
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              const parsed = JSON.parse(text);
              sentLog.push(parsed.requestId + ':' + parsed.status);
              if (parsed.requestId === askA.requestId) return { ok: true, credentials_masked: true };
              history.push({ id: 'o-' + history.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
              return { ok: true, id: 'o-' + history.length };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          isOutOfScope: (req) => req.requestId === askA.requestId,
          maxResponsesPerPoll: 1,
          now: () => nowMs,
        });
        const r1 = await responder.pollOnce();
        expect(r1.errors).toBe(1);
        expect(r1.answered).toBe(0);
        const r2 = await responder.pollOnce();
        expect(r2.answered).toBe(1);
        expect(r2.errors).toBe(0);
        expect(sentLog).toEqual([askA.requestId + ':out_of_scope', askB.requestId + ':answered']);
      }
    });

    test('P5 #3 cancellation & shared-send lifetime: leader cancel mid-send cannot duplicate committed asks', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const sharedReq: LookupRequest = {
        ...CONTRACT_FIXTURE.vectors.turn1Answered.request,
        requestId: 'req-p5-cancel-send',
        expires: nowMs + 60_000,
      };
      const expectedAnswer = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      // 3a) Exact Astra repro: concurrent leader + follower; leader aborts after relaySend started on transport that commits after cancel -> EXACT 1 send!
      {
        const bus = createFakeRelayBus({ maxReturned: 100 });
        const rawTransport = bus.transportFor(hostPeer);
        const sendStarted = Promise.withResolvers<void>();
        const releaseSend = Promise.withResolvers<void>();
        let sendCalls = 0;
        let sendSignalAborted = false;
        const lookup = createAskContextLookup({
          transport: {
            relayHistory(args, callOpts) {
              return rawTransport.relayHistory(args, callOpts);
            },
            async relaySend(args, callOpts) {
              sendCalls++;
              callOpts?.signal?.addEventListener('abort', () => {
                sendSignalAborted = true;
              }, { once: true });
              sendStarted.resolve();
              await releaseSend.promise;
              return rawTransport.relaySend(args, callOpts);
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 2000,
          initialPollMs: 10,
          maxPollMs: 20,
          maxPollsPerCall: 8,
          now: () => nowMs,
        });
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });

        const leaderAc = new AbortController();
        const pLeader = lookup(sharedReq, { signal: leaderAc.signal });
        const pFollower = lookup(sharedReq);
        await sendStarted.promise;
        leaderAc.abort(new Error('leader-cancel-mid-send'));
        expect(await pLeader).toEqual({ status: 'pending' });
        // Give event loop a chance to prove follower does NOT restart and duplicate send
        await new Promise((r) => setTimeout(r, 15));
        expect(sendSignalAborted).toBe(false);
        expect(sendCalls).toBe(1);
        releaseSend.resolve();
        await new Promise((r) => setTimeout(r, 15));
        expect((await responder.pollOnce()).answered).toBe(1);
        expect(await pFollower).toEqual(expectedAnswer);
        expect(sendCalls).toBe(1);
        expect(bus.sends.filter((s) => s.sender === hostPeer).length).toBe(1);
      }

      // 3b) All callers cancel mid-send while transport still commits asynchronously; new caller arrives before commit settles -> waits/reconciles with EXACT 1 send!
      {
        const bus = createFakeRelayBus({ maxReturned: 100 });
        const rawTransport = bus.transportFor(hostPeer);
        const sendStarted = Promise.withResolvers<void>();
        const releaseSend = Promise.withResolvers<void>();
        let sendCalls = 0;
        let sawAbort = false;
        const lookup = createAskContextLookup({
          transport: {
            relayHistory(args, callOpts) {
              return rawTransport.relayHistory(args, callOpts);
            },
            async relaySend(args, callOpts) {
              sendCalls++;
              callOpts?.signal?.addEventListener('abort', () => {
                sawAbort = true;
              }, { once: true });
              sendStarted.resolve();
              await releaseSend.promise;
              // Broker commits despite client abort signal
              return rawTransport.relaySend(args);
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 2000,
          initialPollMs: 10,
          maxPollMs: 20,
          maxPollsPerCall: 8,
          now: () => nowMs,
        });
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });

        const ac1 = new AbortController();
        const p1 = lookup(sharedReq, { signal: ac1.signal });
        await sendStarted.promise;
        ac1.abort(new Error('sole-caller-cancel'));
        expect(await p1).toEqual({ status: 'pending' });
        expect(sawAbort).toBe(true);

        // New caller arrives while first relaySend is STILL in-flight (not yet committed)
        const p2 = lookup(sharedReq);
        await new Promise((r) => setTimeout(r, 15));
        expect(sendCalls).toBe(1);
        releaseSend.resolve();
        await new Promise((r) => setTimeout(r, 15));
        expect((await responder.pollOnce()).answered).toBe(1);
        expect(await p2).toEqual(expectedAnswer);
        expect(sendCalls).toBe(1);
        expect(bus.sends.filter((s) => s.sender === hostPeer).length).toBe(1);
      }

      // 3c) Ambiguous send (commits then rejects after sole caller cancels) -> arriving caller reconciles history, sees live ask, sends 0 duplicates!
      {
        const bus = createFakeRelayBus({ maxReturned: 100 });
        const rawTransport = bus.transportFor(hostPeer);
        const sendStarted = Promise.withResolvers<void>();
        const releaseSend = Promise.withResolvers<void>();
        let sendCalls = 0;
        const lookup = createAskContextLookup({
          transport: {
            relayHistory(args, callOpts) {
              return rawTransport.relayHistory(args, callOpts);
            },
            async relaySend(args, callOpts) {
              sendCalls++;
              sendStarted.resolve();
              await releaseSend.promise;
              await rawTransport.relaySend(args);
              throw new Error('ambiguous-post-commit-disconnect');
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 2000,
          initialPollMs: 10,
          maxPollMs: 20,
          maxPollsPerCall: 8,
          now: () => nowMs,
        });
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });

        const ac1 = new AbortController();
        const p1 = lookup(sharedReq, { signal: ac1.signal });
        await sendStarted.promise;
        ac1.abort(new Error('cancel-before-reject'));
        expect(await p1).toEqual({ status: 'pending' });

        const p2 = lookup(sharedReq);
        releaseSend.resolve();
        await new Promise((r) => setTimeout(r, 15));
        expect((await responder.pollOnce()).answered).toBe(1);
        expect(await p2).toEqual(expectedAnswer);
        expect(sendCalls).toBe(1);
      }

      // 3d) Cancelled send that genuinely aborted WITHOUT committing -> arriving caller waits for settlement, reconciles empty history, and recovers with 1 committed ask
      {
        const bus = createFakeRelayBus({ maxReturned: 100 });
        const rawTransport = bus.transportFor(hostPeer);
        const sendStarted = Promise.withResolvers<void>();
        const releaseSend = Promise.withResolvers<void>();
        let sendCalls = 0;
        const lookup = createAskContextLookup({
          transport: {
            relayHistory(args, callOpts) {
              return rawTransport.relayHistory(args, callOpts);
            },
            async relaySend(args, callOpts) {
              sendCalls++;
              if (sendCalls === 1) {
                sendStarted.resolve();
                await releaseSend.promise;
                // Honours abort and does NOT commit to bus
                return rawTransport.relaySend(args, callOpts);
              }
              return rawTransport.relaySend(args, callOpts);
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 2000,
          initialPollMs: 10,
          maxPollMs: 20,
          maxPollsPerCall: 8,
          now: () => nowMs,
        });
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });

        const ac1 = new AbortController();
        const p1 = lookup(sharedReq, { signal: ac1.signal });
        await sendStarted.promise;
        ac1.abort(new Error('clean-abort-no-commit'));
        expect(await p1).toEqual({ status: 'pending' });

        const p2 = lookup(sharedReq);
        releaseSend.resolve();
        await new Promise((r) => setTimeout(r, 15));
        expect((await responder.pollOnce()).answered).toBe(1);
        expect(await p2).toEqual(expectedAnswer);
        expect(sendCalls).toBe(2);
        // Exactly 1 ask actually committed in bus history
        expect(bus.messages.filter((m) => m.from === hostPeer).length).toBe(1);
      }

      // 3e) Long-expiry leader aborts early leaving short-expiry follower -> shared timer shrinks to follower deadline and aborts cleanly
      {
        let transportAbortedAt = 0;
        const t0 = Date.now();
        const lookup = createAskContextLookup({
          transport: {
            relayHistory(_args, callOpts) {
              return new Promise((_res, rej) => {
                callOpts?.signal?.addEventListener('abort', () => {
                  transportAbortedAt = Date.now() - t0;
                  rej(new Error('shrunk-deadline-abort'));
                }, { once: true });
              });
            },
            async relaySend() {
              throw new Error('should not send');
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 2000,
          callTimeoutMs: 1500,
        });
        const liveNow = Date.now();
        const longReq: LookupRequest = { ...sharedReq, requestId: 'req-shrink-timer', expires: liveNow + 60_000 };
        const shortReq: LookupRequest = { ...sharedReq, requestId: 'req-shrink-timer', expires: liveNow + 70 };
        const leaderAc = new AbortController();
        const pLong = lookup(longReq, { signal: leaderAc.signal });
        const pShort = lookup(shortReq);
        setTimeout(() => leaderAc.abort(new Error('long-leader-cancel')), 15);
        expect(await pLong).toEqual({ status: 'pending' });
        expect(await pShort).toEqual({ status: 'pending' });
        expect(transportAbortedAt).toBeGreaterThanOrEqual(45);
        // gstack-timing-ok: verifies flight aborts at follower's 70ms deadline rather than lingering to leader's 1500ms/2000ms budget
        expect(transportAbortedAt).toBeLessThan(400);
      }
    });

    test('P5 #4 bounded fairness beyond failure-tracking capacity: 258+ asks across explicit lanes never starve tail healthy ask', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;

      // Exact Astra repro: 3 explicit lanes holding 258 asks (257 persistently rejected, final 1 healthy), cap=1 -> healthy ask succeeds within <=258 polls!
      const lanes = ['lane-a', 'lane-b', 'lane-c'] as const;
      const asks = Array.from({ length: 258 }, (_, i) =>
        buildAskEnvelope({
          ...baseReq,
          requestId: 'req-cap256-' + String(i).padStart(4, '0'),
          expires: nowMs + 60_000,
        }),
      ).sort((x, y) => (x.requestId < y.requestId ? -1 : 1));
      const healthyAsk = asks[asks.length - 1]!;
      const laneMsgs = new Map<string, RelayHistoryMessage[]>(lanes.map((l) => [l, []]));
      asks.forEach((ask, idx) => {
        const lane = lanes[Math.floor(idx / 90)]!;
        laneMsgs.get(lane)!.push({
          id: 'a-' + idx,
          from: hostPeer,
          lane,
          text: JSON.stringify(ask),
          thread_id: null,
          created_at: null,
        });
      });

      const attemptedIds = new Set<string>();
      let healthyServedAtPoll = -1;
      const responder = createAskContextResponder({
        transport: {
          async relayHistory(args) {
            return { messages: [...(laneMsgs.get(args.lane ?? '') ?? [])] };
          },
          async relaySend({ text }) {
            const parsed = JSON.parse(text);
            attemptedIds.add(parsed.requestId);
            if (parsed.requestId !== healthyAsk.requestId) {
              return { ok: false };
            }
            laneMsgs.get(lanes[0])!.push({
              id: 'ans-healthy',
              from: coordinatorPeer,
              lane: lanes[0],
              text,
              thread_id: null,
              created_at: null,
            });
            return { ok: true, id: 'ans-healthy' };
          },
        },
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        laneMode: { kind: 'explicit', lanes: [...lanes] },
        maxResponsesPerPoll: 1,
        now: () => nowMs,
      });

      for (let poll = 1; poll <= 265; poll += 1) {
        const res = await responder.pollOnce();
        if (res.answered === 1) {
          healthyServedAtPoll = poll;
          break;
        }
      }
      expect(healthyServedAtPoll).toBeGreaterThan(0);
      expect(healthyServedAtPoll).toBeLessThanOrEqual(258);
      expect(attemptedIds.has(healthyAsk.requestId)).toBe(true);
    });

    test('P5 #5 combined state-machine stress: saturation (>256 failing) + eviction conflict + masked compact fallback + mid-send leader cancel', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const lanes = ['lane-1', 'lane-2', 'lane-3'] as const;

      // Build 257 failing asks + 1 masked-fallback ask + 1 evicted-conflict ask + 1 healthy tail ask = 260 asks across 3 explicit lanes
      const failingAsks = Array.from({ length: 257 }, (_, i) =>
        buildAskEnvelope({ ...baseReq, requestId: 'req-comb-fail-' + String(i).padStart(4, '0'), expires: nowMs + 60_000 }),
      );
      const maskedAsk = buildAskEnvelope({ ...baseReq, requestId: 'req-comb-masked', expires: nowMs + 50_000 });
      const origConflictReq: LookupRequest = { ...baseReq, requestId: 'req-comb-conflict', expires: nowMs + 65_000 };
      const origConflictAsk = buildAskEnvelope(origConflictReq);
      const origConflictAns = buildAnswerEnvelope(origConflictAsk, CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult);
      const changedConflictAsk = buildAskEnvelope({ ...origConflictReq, question: 'Changed question after eviction in combined stress' });
      const healthyTailReq: LookupRequest = { ...baseReq, requestId: 'req-comb-healthy-tail', expires: nowMs + 90_000 };

      // Lookup instance sends healthyTailReq concurrently with mid-send leader cancel -> commits exact 1 ask into lane-1
      const laneHist = new Map<string, RelayHistoryMessage[]>(lanes.map((l) => [l, []]));
      // Lane 1 has origConflictAns at index 0, maskedAsk, changedConflictAsk, and failing asks up to 100
      laneHist.get('lane-1')!.push(
        { id: 'c-orig-ans', from: coordinatorPeer, lane: 'lane-1', text: JSON.stringify(origConflictAns), thread_id: null, created_at: null },
        { id: 'm-ask', from: hostPeer, lane: 'lane-1', text: JSON.stringify(maskedAsk), thread_id: null, created_at: null },
        { id: 'c-changed-ask', from: hostPeer, lane: 'lane-1', text: JSON.stringify(changedConflictAsk), thread_id: null, created_at: null },
      );
      for (let i = 0; i < 97; i += 1) {
        laneHist.get('lane-1')!.push({ id: 'f1-' + i, from: hostPeer, lane: 'lane-1', text: JSON.stringify(failingAsks[i]!), thread_id: null, created_at: null });
      }
      for (let i = 97; i < 180; i += 1) {
        laneHist.get('lane-2')!.push({ id: 'f2-' + i, from: hostPeer, lane: 'lane-2', text: JSON.stringify(failingAsks[i]!), thread_id: null, created_at: null });
      }
      for (let i = 180; i < 257; i += 1) {
        laneHist.get('lane-3')!.push({ id: 'f3-' + i, from: hostPeer, lane: 'lane-3', text: JSON.stringify(failingAsks[i]!), thread_id: null, created_at: null });
      }

      const sendStarted = Promise.withResolvers<void>();
      const releaseSend = Promise.withResolvers<void>();
      let hostSendCalls = 0;
      const lookup = createAskContextLookup({
        transport: {
          async relayHistory(args) {
            return { messages: [...(laneHist.get(args.lane ?? 'lane-1') ?? [])].slice(-100) };
          },
          async relaySend(args) {
            hostSendCalls++;
            sendStarted.resolve();
            await releaseSend.promise;
            const l = laneHist.get(args.lane ?? 'lane-1')!;
            l.push({ id: 'tail-ask-' + hostSendCalls, from: hostPeer, lane: args.lane ?? 'lane-1', text: args.text, thread_id: null, created_at: null });
            if (l.length > 100) l.shift();
            return { ok: true, id: 'tail-ask-' + hostSendCalls };
          },
        },
        coordinatorPeer,
        selfPeer: hostPeer,
        laneMode: { kind: 'explicit', lanes: [...lanes] },
        waitBudgetMs: 10000,
        initialPollMs: 5,
        maxPollMs: 15,
        maxPollsPerCall: 100,
        now: () => nowMs,
      });

      let maskedCompactFails = 2;
      const maskedStatuses: string[] = [];
      const conflictAnswerStatuses: string[] = [];
      let tailAnswered = false;
      const failingSet = new Set(failingAsks.map((a) => a.requestId));

      const responder = createAskContextResponder({
        transport: {
          async relayHistory(args) {
            return { messages: [...(laneHist.get(args.lane ?? 'lane-1') ?? [])].slice(-100) };
          },
          async relaySend({ text, lane }) {
            const parsed = JSON.parse(text);
            if (failingSet.has(parsed.requestId)) return { ok: false };
            if (parsed.requestId === maskedAsk.requestId) {
              maskedStatuses.push(parsed.status);
              if (parsed.status === 'answered') return { ok: true, credentials_masked: true };
              if (maskedCompactFails > 0) {
                maskedCompactFails--;
                return { ok: true, credentials_masked: true };
              }
            }
            if (parsed.requestId === changedConflictAsk.requestId) {
              conflictAnswerStatuses.push(parsed.status);
            }
            if (parsed.requestId === buildAskEnvelope(healthyTailReq).requestId) {
              tailAnswered = true;
            }
            const l = laneHist.get(lane ?? 'lane-1')!;
            l.push({ id: 'resp-' + l.length + '-' + Math.random(), from: coordinatorPeer, lane: lane ?? 'lane-1', text, thread_id: null, created_at: null });
            if (l.length > 100) l.shift(); // evicts oldest in lane-1 (evicting origConflictAns!)
            return { ok: true, id: 'resp-' + l.length };
          },
        },
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        laneMode: { kind: 'explicit', lanes: [...lanes] },
        maxResponsesPerPoll: 1,
        now: () => nowMs,
      });

      // Poll 1 sees origConflictAns + changedConflictAsk (records conflict), tries maskedAsk excerpt (masked -> pending fallback)
      const p1 = await responder.pollOnce();
      expect(p1.errors).toBe(1);
      expect(p1.answered).toBe(0);

      // Now concurrent lookup callers submit healthyTailReq; leader cancels mid-send; commit pushes lane-1 past 100 -> EVICTS origConflictAns!
      const leaderAc = new AbortController();
      const pLeader = lookup(healthyTailReq, { signal: leaderAc.signal });
      const pFollower = lookup(healthyTailReq);
      await sendStarted.promise;
      leaderAc.abort(new Error('comb-leader-cancel'));
      expect(await pLeader).toEqual({ status: 'pending' });
      releaseSend.resolve();
      await new Promise((r) => setTimeout(r, 15));
      expect(hostSendCalls).toBe(1);
      // Verify origConflictAns was actually evicted from lane-1's 100-message window!
      expect(laneHist.get('lane-1')!.some((m) => m.id === 'c-orig-ans')).toBe(false);

      // Run bounded polls until conflict, tail healthy ask, and masked fallback all settle
      for (let poll = 2; poll <= 270 && (!tailAnswered || conflictAnswerStatuses.length === 0 || maskedCompactFails > 0); poll += 1) {
        await responder.pollOnce();
      }
      // Run bounded polls so maskedAsk gets its retry once masking cleared
      for (let extra = 0; extra < 265 && maskedStatuses[maskedStatuses.length - 1] !== 'unavailable'; extra += 1) {
        await responder.pollOnce();
      }

      expect(conflictAnswerStatuses).toEqual(['conflict']);
      expect(tailAnswered).toBe(true);
      expect(hostSendCalls).toBe(1);
      // Masked ask tried answered ONCE, then ONLY compact unavailable thereafter (never alternated back to answered!)
      expect(maskedStatuses[0]).toBe('answered');
      expect(maskedStatuses.slice(1).every((s) => s === 'unavailable')).toBe(true);
      expect(await pFollower).toEqual(CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult);
    });
    test('P6 #1 responder lifecycle: short duplicate ask cannot shorten live conflict expiry below longest observed grant', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      let currentNow = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const reqId = 'req-p6-1-short-dup-conflict';

      const longAsk = buildAskEnvelope({ ...baseReq, requestId: reqId, expires: currentNow + 60_000 });
      const shortDupAsk = buildAskEnvelope({ ...baseReq, requestId: reqId, expires: currentNow + 1_000 });
      const shortConflictAsk = buildAskEnvelope({
        ...baseReq,
        requestId: reqId,
        question: 'Conflicting short-lived question on the same requestId',
        expires: currentNow + 1_000,
      });

      let historyMessages: RelayHistoryMessage[] = [
        { id: 'long-ask', from: hostPeer, text: JSON.stringify(longAsk), thread_id: null, created_at: null },
        { id: 'short-dup', from: hostPeer, text: JSON.stringify(shortDupAsk), thread_id: null, created_at: null },
        { id: 'short-conflict', from: hostPeer, text: JSON.stringify(shortConflictAsk), thread_id: null, created_at: null },
      ];
      const sentStatuses: string[] = [];

      const responder = createAskContextResponder({
        transport: {
          async relayHistory() {
            return { messages: [...historyMessages] };
          },
          async relaySend({ text }) {
            const parsed = JSON.parse(text);
            sentStatuses.push(parsed.status);
            return { ok: true, id: 'ans-' + sentStatuses.length };
          },
        },
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        now: () => currentNow,
      });

      // Poll 1 at t=0: observes longAsk (60s), shortDupAsk (1s), and shortConflictAsk (1s) -> answers conflict
      const p1 = await responder.pollOnce();
      expect(p1.conflicts).toBe(1);
      expect(sentStatuses).toEqual(['conflict']);

      // Conflict reply scrolls out; empty poll runs at t=+2s (after 1s copies expired, while 60s grant is STILL live)
      currentNow = CONTRACT_FIXTURE.nowMs + 2_000;
      historyMessages = [];
      await responder.pollOnce();

      // Poll 3 at t=+3s: still-live 60s ask replays -> MUST remain conflict, NEVER answered
      currentNow = CONTRACT_FIXTURE.nowMs + 3_000;
      historyMessages = [
        { id: 'long-ask-replay', from: hostPeer, text: JSON.stringify(longAsk), thread_id: null, created_at: null },
      ];
      const p3 = await responder.pollOnce();
      expect(p3.conflicts).toBe(1);
      expect(sentStatuses).toEqual(['conflict', 'conflict']);

      // After the 60s grant itself expires (t=+61s) and history is empty, conflict state prunes cleanly
      currentNow = CONTRACT_FIXTURE.nowMs + 61_000;
      historyMessages = [];
      await responder.pollOnce();
      const postExpiryAsk = buildAskEnvelope({ ...baseReq, requestId: reqId, expires: currentNow + 10_000 });
      historyMessages = [
        { id: 'post-expiry', from: hostPeer, text: JSON.stringify(postExpiryAsk), thread_id: null, created_at: null },
      ];
      const p5 = await responder.pollOnce();
      expect(p5.conflicts).toBe(0);
      expect(p5.answered).toBe(1);
      expect(sentStatuses).toEqual(['conflict', 'conflict', 'answered']);
    });

    test('P6 #2 lookup lifecycle: lost send ACK never blocks retries from reading verified answer in history', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const req: LookupRequest = {
        ...CONTRACT_FIXTURE.vectors.turn1Answered.request,
        requestId: 'req-p6-2-lost-ack',
        expires: nowMs + 60_000,
      };
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;
      const ask = buildAskEnvelope(req);
      const ans = buildAnswerEnvelope(ask, expected);

      const history: RelayHistoryMessage[] = [];
      let historyCalls = 0;
      let sendCalls = 0;
      const releaseNever = Promise.withResolvers<RelaySendResult>();

      const lookup = createAskContextLookup({
        transport: {
          async relayHistory() {
            historyCalls++;
            return { messages: [...history] };
          },
          async relaySend({ text }) {
            sendCalls++;
            // Send commits to broker history, then its ACK promise never settles
            history.push({ id: 'committed-ask', from: hostPeer, text, thread_id: null, created_at: null });
            return await releaseNever.promise;
          },
        },
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 40,
        callTimeoutMs: 1500,
        initialPollMs: 10,
        maxPollMs: 15,
        maxPollsPerCall: 4,
        now: () => nowMs,
      });

      // Attempt 1: sends ask (committed to broker, ACK never settles), wait budget (40ms) expires -> pending
      const r1 = await lookup(req);
      expect(r1).toEqual({ status: 'pending' });
      expect(sendCalls).toBe(1);
      const readsAfterAttempt1 = historyCalls;

      // Coordinator now posts verified answer while send #1 ACK is STILL unsettled
      history.push({ id: 'posted-ans', from: coordinatorPeer, text: JSON.stringify(ans), thread_id: null, created_at: null });

      // Retries with waitBudgetMs (40ms) < callTimeoutMs (1500ms) MUST read history and return verified answer immediately, without duplicate sends
      const r2 = await lookup(req);
      expect(r2).toEqual(expected);
      expect(sendCalls).toBe(1);
      expect(historyCalls).toBeGreaterThan(readsAfterAttempt1);

      // Clean up unsettled promise so test exits cleanly
      releaseNever.resolve({ ok: true, id: 'late-ack' });
    });

    test('P6 #3 responder lifecycle: unserved asks get a turn even when all earlier replays succeed across lanes', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const lanes = ['lane-1', 'lane-2', 'lane-3'] as const;

      // 102 distinct asks split evenly across two secondary lanes (51 on lane-2, 51 on lane-3)
      const asks = Array.from({ length: 102 }, (_, i) =>
        buildAskEnvelope({
          ...baseReq,
          requestId: 'req-p6-3-fair-' + String(i).padStart(3, '0'),
          expires: nowMs + 60_000 + i * 100,
        }),
      );
      const laneHist = new Map<string, RelayHistoryMessage[]>(lanes.map((l) => [l, []]));
      for (let i = 0; i < 51; i += 1) {
        laneHist.get('lane-2')!.push({ id: 'a2-' + i, from: hostPeer, lane: 'lane-2', text: JSON.stringify(asks[i]!), thread_id: null, created_at: null });
      }
      for (let i = 51; i < 102; i += 1) {
        laneHist.get('lane-3')!.push({ id: 'a3-' + i, from: hostPeer, lane: 'lane-3', text: JSON.stringify(asks[i]!), thread_id: null, created_at: null });
      }

      const servedIds = new Set<string>();
      let totalSends = 0;
      const responder = createAskContextResponder({
        transport: {
          async relayHistory(args) {
            return { messages: [...(laneHist.get(args.lane ?? 'lane-1') ?? [])].slice(-100) };
          },
          async relaySend({ text, lane }) {
            totalSends++;
            const parsed = JSON.parse(text);
            servedIds.add(parsed.requestId);
            const target = laneHist.get(lane ?? 'lane-1')!;
            target.push({ id: 'reply-' + totalSends, from: coordinatorPeer, lane: lane ?? 'lane-1', text, thread_id: null, created_at: null });
            if (target.length > 100) target.shift(); // evicts oldest reply on lane-1 after 100 replies!
            return { ok: true, id: 'reply-' + totalSends };
          },
        },
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        laneMode: { kind: 'explicit', lanes: [...lanes] },
        maxResponsesPerPoll: 1,
        now: () => nowMs,
      });

      // Every one of the 102 distinct asks MUST be served within 102 polls (never starved by scrolled-out replays of asks 1..101)
      for (let poll = 0; poll < 102; poll += 1) {
        const res = await responder.pollOnce();
        expect(res.answered).toBe(1);
        expect(res.errors).toBe(0);
      }
      expect(totalSends).toBe(102);
      expect(servedIds.size).toBe(102);
      expect(servedIds.has(asks[101]!.requestId)).toBe(true);
    });

    test('P6 #4 lookup lifecycle: live unsettled sends are never evicted at capacity (backpressure preserves dedup)', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      const releaseAll = Promise.withResolvers<void>();
      const history: RelayHistoryMessage[] = [];
      const committedIds: string[] = [];
      let sendStartedCount = 0;
      const reached256 = Promise.withResolvers<void>();

      const lookup = createAskContextLookup({
        transport: {
          async relayHistory() {
            return { messages: [...history] };
          },
          async relaySend({ text }) {
            sendStartedCount++;
            if (sendStartedCount === 256) reached256.resolve();
            const parsed = JSON.parse(text);
            await releaseAll.promise;
            committedIds.push(parsed.requestId);
            return { ok: true, id: 'commit-' + committedIds.length };
          },
        },
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 500,
        callTimeoutMs: 500,
        initialPollMs: 5,
        maxPollMs: 10,
        maxPollsPerCall: 2,
        now: () => nowMs,
      });

      // Fill all 256 unsettled live send slots and cancel their callers while transport is still committing
      const reqs = Array.from({ length: 257 }, (_, i) => ({
        ...baseReq,
        requestId: 'req-p6-4-cap-' + String(i).padStart(3, '0'),
        expires: nowMs + 60_000,
      }));
      const controllers = Array.from({ length: 256 }, () => new AbortController());
      const first256 = controllers.map((ac, i) => lookup(reqs[i]!, { signal: ac.signal }));
      await reached256.promise;
      for (const ac of controllers) ac.abort(new Error('cancel-while-committing'));
      const settled256 = await Promise.all(first256);
      expect(settled256.every((r) => 'status' in r && r.status === 'pending')).toBe(true);
      expect(sendStartedCount).toBe(256);

      // 257th distinct ask hits capacity backpressure: MUST NOT evict ID #0 and MUST NOT emit a 257th send before a slot frees
      const ac257 = new AbortController();
      const p257 = lookup(reqs[256]!, { signal: ac257.signal });
      await new Promise((r) => setTimeout(r, 20));
      expect(sendStartedCount).toBe(256);
      ac257.abort(new Error('cancel-backpressured-257'));
      expect(await p257).toEqual({ status: 'pending' });
      expect(sendStartedCount).toBe(256);

      // Retrying ID #0 while all 256 are still unsettled MUST stay deduplicated (no duplicate send!)
      const acRetry0 = new AbortController();
      const pRetry0 = lookup(reqs[0]!, { signal: acRetry0.signal });
      await new Promise((r) => setTimeout(r, 20));
      acRetry0.abort(new Error('cancel-retry-0'));
      expect(await pRetry0).toEqual({ status: 'pending' });
      expect(sendStartedCount).toBe(256);

      // Meanwhile, an ask whose verified answer is ALREADY in history remains readable even at 256/256 capacity!
      const alreadyAnsweredReq: LookupRequest = { ...baseReq, requestId: 'req-p6-4-preanswered', expires: nowMs + 60_000 };
      const alreadyAnsweredEnv = buildAnswerEnvelope(buildAskEnvelope(alreadyAnsweredReq), expected);
      history.push({ id: 'pre-ans', from: coordinatorPeer, text: JSON.stringify(alreadyAnsweredEnv), thread_id: null, created_at: null });
      expect(await lookup(alreadyAnsweredReq)).toEqual(expected);

      // Release transport: exact 256 commits (zero duplicates for ID #0!), then ID #256 immediately admits and commits (257 total)
      releaseAll.resolve();
      await new Promise((r) => setTimeout(r, 15));
      expect(committedIds.length).toBe(256);
      expect(new Set(committedIds).size).toBe(256);

      const ans257 = buildAnswerEnvelope(buildAskEnvelope(reqs[256]!), expected);
      const p257Final = lookup(reqs[256]!);
      await new Promise((r) => setTimeout(r, 15));
      history.push({ id: 'ans-257', from: coordinatorPeer, text: JSON.stringify(ans257), thread_id: null, created_at: null });
      expect(await p257Final).toEqual(expected);
      expect(committedIds.length).toBe(257);
      expect(new Set(committedIds).size).toBe(257);
    });

    test('P6 #5 lookup lifecycle: synchronous caller abort during relayHistory startup cancels transport immediately', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const req: LookupRequest = {
        ...CONTRACT_FIXTURE.vectors.turn1Answered.request,
        requestId: 'req-p6-5-sync-abort',
        expires: nowMs + 60_000,
      };
      const callerAc = new AbortController();
      let transportSignalAborted = false;

      const lookup = createAskContextLookup({
        transport: {
          relayHistory(_args, opts) {
            callerAc.abort(new Error('sync-abort-during-startup'));
            return new Promise((_resolve, reject) => {
              if (opts?.signal?.aborted) {
                transportSignalAborted = true;
                reject(opts.signal.reason);
                return;
              }
              opts?.signal?.addEventListener('abort', () => {
                transportSignalAborted = true;
                reject(opts.signal!.reason);
              }, { once: true });
            });
          },
          async relaySend() {
            throw new Error('should not send');
          },
        },
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 1000,
        callTimeoutMs: 700,
        now: () => nowMs,
      });

      const t0 = Date.now();
      const res = await lookup(req, { signal: callerAc.signal });
      const elapsed = Date.now() - t0;
      expect(res).toEqual({ status: 'pending' });
      expect(transportSignalAborted).toBe(true);
      expect(elapsed).toBeLessThan(200);
    });

    test('P6 #6 combined deterministic schedule: expiry transitions, mixed retries, failures, successes, masked fallback delivery, and send capacity backpressure', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      let currentNow = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;
      const lanes = ['lane-1', 'lane-2', 'lane-3'] as const;

      // 1) Multi-lane responder history combining:
      //    - 104 asks across lane-2 (52) & lane-3 (52): 20 failing, 1 masked-excerpt -> compact fallback, 1 short-dup+long-grant conflict, 82 healthy
      //    - Replies land on lane-1 (100-msg cap) so replies scroll out while asks remain visible on lane-2/lane-3!
      const laneHist = new Map<string, RelayHistoryMessage[]>(lanes.map((l) => [l, []]));
      const failingReqs = Array.from({ length: 20 }, (_, i) => ({
        ...baseReq,
        requestId: 'req-sched-fail-' + String(i).padStart(2, '0'),
        expires: currentNow + 60_000 + i * 10,
      }));
      const failingWireIds = new Set(failingReqs.map((r) => buildAskEnvelope(r).requestId));

      const maskedReq: LookupRequest = { ...baseReq, requestId: 'req-sched-masked', expires: currentNow + 50_000 };
      const maskedAsk = buildAskEnvelope(maskedReq);

      const conflictReqLong: LookupRequest = { ...baseReq, requestId: 'req-sched-conflict', expires: currentNow + 60_000 };
      const conflictAskLong = buildAskEnvelope(conflictReqLong);
      const conflictAskShortDup = buildAskEnvelope({ ...conflictReqLong, expires: currentNow + 1_000 });
      const conflictAskShortOther = buildAskEnvelope({ ...conflictReqLong, question: 'Different short conflict question', expires: currentNow + 1_000 });

      const healthyReqs = Array.from({ length: 82 }, (_, i) => ({
        ...baseReq,
        requestId: 'req-sched-ok-' + String(i).padStart(3, '0'),
        expires: currentNow + 65_000 + i * 10,
      }));
      const healthyWireIds = new Set(healthyReqs.map((r) => buildAskEnvelope(r).requestId));

      // Place failing + masked + conflict asks on lane-2, healthy asks across lane-2 & lane-3
      const l2 = laneHist.get('lane-2')!;
      const l3 = laneHist.get('lane-3')!;
      l2.push(
        { id: 'c-long', from: hostPeer, lane: 'lane-2', text: JSON.stringify(conflictAskLong), thread_id: null, created_at: null },
        { id: 'c-sdup', from: hostPeer, lane: 'lane-2', text: JSON.stringify(conflictAskShortDup), thread_id: null, created_at: null },
        { id: 'c-soth', from: hostPeer, lane: 'lane-2', text: JSON.stringify(conflictAskShortOther), thread_id: null, created_at: null },
        { id: 'm-ask', from: hostPeer, lane: 'lane-2', text: JSON.stringify(maskedAsk), thread_id: null, created_at: null },
      );
      for (const r of failingReqs) {
        l2.push({ id: 'f-' + r.requestId, from: hostPeer, lane: 'lane-2', text: JSON.stringify(buildAskEnvelope(r)), thread_id: null, created_at: null });
      }
      for (let i = 0; i < 28; i += 1) {
        l2.push({ id: 'h2-' + i, from: hostPeer, lane: 'lane-2', text: JSON.stringify(buildAskEnvelope(healthyReqs[i]!)), thread_id: null, created_at: null });
      }
      for (let i = 28; i < 82; i += 1) {
        l3.push({ id: 'h3-' + i, from: hostPeer, lane: 'lane-3', text: JSON.stringify(buildAskEnvelope(healthyReqs[i]!)), thread_id: null, created_at: null });
      }

      let maskedCompactFails = 1;
      let maskedDelivered = false;
      const maskedAttemptedStatuses: string[] = [];
      const conflictStatuses: string[] = [];
      const servedHealthy = new Set<string>();
      const responder = createAskContextResponder({
        transport: {
          async relayHistory(args) {
            return { messages: [...(laneHist.get(args.lane ?? 'lane-1') ?? [])].slice(-100) };
          },
          async relaySend({ text, lane }) {
            const parsed = JSON.parse(text);
            if (failingWireIds.has(parsed.requestId)) return { ok: false };
            if (parsed.requestId === maskedAsk.requestId) {
              maskedAttemptedStatuses.push(parsed.status);
              if (parsed.status === 'answered') return { ok: true, credentials_masked: true };
              if (maskedCompactFails > 0) {
                maskedCompactFails--;
                return { ok: true, credentials_masked: true };
              }
              maskedDelivered = true;
            }
            if (parsed.requestId === conflictAskLong.requestId) {
              conflictStatuses.push(parsed.status);
            }
            if (healthyWireIds.has(parsed.requestId)) {
              servedHealthy.add(parsed.requestId);
            }
            const target = laneHist.get(lane ?? 'lane-1')!;
            target.push({ id: 'r-' + target.length + '-' + parsed.requestId, from: coordinatorPeer, lane: lane ?? 'lane-1', text, thread_id: null, created_at: null });
            if (target.length > 100) target.shift();
            return { ok: true, id: 'ok-' + parsed.requestId };
          },
        },
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        laneMode: { kind: 'explicit', lanes: [...lanes] },
        maxResponsesPerPoll: 1,
        now: () => currentNow,
      });

      // Poll 1 at t=0 handles conflict (earliest 1s copy), records conflict with 60s max expiry
      await responder.pollOnce();
      expect(conflictStatuses).toEqual(['conflict']);

      // Advance clock to t=+2s so 1s conflict copies expire while 60s conflict grant stays live; run 110 polls
      currentNow = CONTRACT_FIXTURE.nowMs + 2_000;
      for (let i = 0; i < 110; i += 1) {
        await responder.pollOnce();
      }
      // Every single one of the 82 healthy asks MUST have been served despite 20 failing asks and scrolled-out replies!
      expect(servedHealthy.size).toBe(82);

      // Run one more round so masked compact fallback succeeds once transient masking clears, and verify delivery in history!
      for (let i = 0; i < 110 && !maskedDelivered; i += 1) {
        await responder.pollOnce();
      }
      expect(maskedDelivered).toBe(true);
      expect(maskedAttemptedStatuses[0]).toBe('answered');
      expect(maskedAttemptedStatuses.slice(1).every((s) => s === 'unavailable')).toBe(true);
      expect(
        laneHist.get('lane-1')!.some((m) => {
          if (m.from !== coordinatorPeer || typeof m.text !== 'string') return false;
          const env = parseWireEnvelope(m.text);
          return env?.kind === 'answer' && env.requestId === maskedAsk.requestId && env.status === 'unavailable';
        }),
      ).toBe(true);

      // Push enough replies to ensure original conflict answer scrolled out of lane-1, run an empty poll, then replay longAsk -> MUST still return conflict!
      const savedL2 = [...laneHist.get('lane-2')!];
      const savedL3 = [...laneHist.get('lane-3')!];
      laneHist.set('lane-1', []);
      laneHist.set('lane-2', []);
      laneHist.set('lane-3', []);
      currentNow = CONTRACT_FIXTURE.nowMs + 5_000;
      await responder.pollOnce();
      laneHist.set('lane-2', [{ id: 'c-long-late', from: hostPeer, lane: 'lane-2', text: JSON.stringify(conflictAskLong), thread_id: null, created_at: null }]);
      await responder.pollOnce();
      expect(conflictStatuses).toEqual(['conflict', 'conflict']);
      expect(savedL2.length + savedL3.length).toBeGreaterThan(100);

      // 2) Lookup side: mix rejected mid-flight send retry + lost-ACK send + 256-slot capacity backpressure -> zero duplicate sends, verified answers read!
      const lookupHistory: RelayHistoryMessage[] = [];
      const gateCap = Promise.withResolvers<void>();
      const gateLostAck = Promise.withResolvers<RelaySendResult>();
      const gateFailOnce = Promise.withResolvers<RelaySendResult>();
      const sendCounts = new Map<string, number>();
      let capStarted = 0;
      const capFull = Promise.withResolvers<void>();

      const lookupNow = CONTRACT_FIXTURE.nowMs;
      const lostAckReq: LookupRequest = { ...baseReq, requestId: 'req-sched-lost-ack', expires: lookupNow + 60_000 };
      const failOnceReq: LookupRequest = { ...baseReq, requestId: 'req-sched-fail-once', expires: lookupNow + 60_000 };
      const lostAckWire = buildAskEnvelope(lostAckReq).requestId;
      const failOnceWire = buildAskEnvelope(failOnceReq).requestId;
      let failOnceAttempts = 0;

      const lookup = createAskContextLookup({
        transport: {
          async relayHistory() {
            return { messages: [...lookupHistory] };
          },
          async relaySend({ text }) {
            const parsed = JSON.parse(text);
            sendCounts.set(parsed.requestId, (sendCounts.get(parsed.requestId) ?? 0) + 1);
            if (parsed.requestId === lostAckWire) {
              lookupHistory.push({ id: 'lost-ask', from: hostPeer, text, thread_id: null, created_at: null });
              return await gateLostAck.promise;
            }
            if (parsed.requestId === failOnceWire) {
              failOnceAttempts++;
              if (failOnceAttempts === 1) return await gateFailOnce.promise;
              lookupHistory.push({
                id: 'fail-once-ans',
                from: coordinatorPeer,
                text: JSON.stringify(buildAnswerEnvelope(buildAskEnvelope(failOnceReq), expected)),
                thread_id: null,
                created_at: null,
              });
              return { ok: true, id: 'fail-once-ok' };
            }
            capStarted++;
            if (capStarted === 254) capFull.resolve();
            await gateCap.promise;
            return { ok: true, id: 'cap-ok' };
          },
        },
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 45,
        callTimeoutMs: 1500,
        initialPollMs: 5,
        maxPollMs: 10,
        maxPollsPerCall: 8,
        now: () => lookupNow,
      });

      // Slot 1: lostAckReq (commits, ACK never settles); Slot 2: failOnceReq (caller cancels, later rejects); Slots 3..256: 254 backpressure fillers -> total 256 live unsettled!
      expect(await lookup(lostAckReq)).toEqual({ status: 'pending' });
      const failAc = new AbortController();
      const pFail1 = lookup(failOnceReq, { signal: failAc.signal });
      await new Promise((r) => setTimeout(r, 10));
      failAc.abort(new Error('cancel-fail-once'));
      expect(await pFail1).toEqual({ status: 'pending' });

      const capAcs = Array.from({ length: 254 }, () => new AbortController());
      const capReqs = Array.from({ length: 254 }, (_, i) => ({
        ...baseReq,
        requestId: 'req-sched-cap-' + String(i).padStart(3, '0'),
        expires: lookupNow + 60_000,
      }));
      const capPromises = capAcs.map((ac, i) => lookup(capReqs[i]!, { signal: ac.signal }));
      await capFull.promise;
      for (const ac of capAcs) ac.abort(new Error('cancel-cap'));
      await Promise.all(capPromises);

      // At 256/256 capacity: 257th ask is backpressured (0 sends), while lostAckReq STILL reads its posted verified answer immediately!
      const extraReq: LookupRequest = { ...baseReq, requestId: 'req-sched-extra-257', expires: lookupNow + 60_000 };
      const extraAc = new AbortController();
      const pExtra = lookup(extraReq, { signal: extraAc.signal });
      await new Promise((r) => setTimeout(r, 15));
      extraAc.abort(new Error('cancel-extra'));
      expect(await pExtra).toEqual({ status: 'pending' });
      expect(sendCounts.get(buildAskEnvelope(extraReq).requestId) ?? 0).toBe(0);

      lookupHistory.push({
        id: 'lost-ans',
        from: coordinatorPeer,
        text: JSON.stringify(buildAnswerEnvelope(buildAskEnvelope(lostAckReq), expected)),
        thread_id: null,
        created_at: null,
      });
      expect(await lookup(lostAckReq)).toEqual(expected);
      expect(sendCounts.get(lostAckWire)).toBe(1);

      // Reject failOnceReq's first send -> frees 1 slot -> retrying failOnceReq cleanly sends attempt #2 and gets verified answer!
      gateFailOnce.reject(new Error('transient-transport-failure'));
      await new Promise((r) => setTimeout(r, 10));
      expect(await lookup(failOnceReq)).toEqual(expected);
      expect(sendCounts.get(failOnceWire)).toBe(2);

      // Release all remaining pending sends cleanly
      gateCap.resolve();
      gateLostAck.resolve({ ok: true, id: 'late-lost-ack' });
    });

    test('P7 #1 responder lifecycle: known live conflict overrides old success after constrained dispatch and expiry of short conflicting ask', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      let nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expectedA = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      const askA = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-1-conflict', question: baseReq.question, expires: nowMs + 60_000 });
      const ansA = buildAnswerEnvelope(askA, expectedA);
      const askB = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-1-conflict', question: 'Different conflicting question B', expires: nowMs + 1_000 });
      const askUrgent = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-1-urgent', question: baseReq.question, expires: nowMs + 500 });

      const bus = createFakeRelayBus({ maxReturned: 100 });
      // History holds live ask A, A's prior success answer, short-lived conflicting ask B, and unrelated earlier-deadline askUrgent
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askA), thread_id: null, created_at: null });
      bus.pushRaw({ from: coordinatorPeer, to: hostPeer, text: JSON.stringify(ansA), thread_id: null, created_at: null });
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askB), thread_id: null, created_at: null });
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askUrgent), thread_id: null, created_at: null });

      const responder = createAskContextResponder({
        transport: bus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        maxResponsesPerPoll: 1,
        now: () => nowMs,
      });

      // Poll 1: askUrgent consumes the 1-response cap; conflict for req-p7-1-conflict is observed but deferred
      const p1 = await responder.pollOnce();
      expect(p1.answered).toBe(1);
      expect(p1.conflicts).toBe(0);

      // Advance clock past askB expiry (nowMs + 2s) while askA (nowMs + 60s) and ansA remain live in history
      nowMs += 2_000;

      // Poll 2: known live conflict MUST override A's old success answer and emit a conflict reply
      const p2 = await responder.pollOnce();
      expect(p2.conflicts).toBe(1);
      expect(p2.answered).toBe(1);

      const reduced = reduceAnswerMessages(
        bus.messages.map((m) => ({ id: m.id, from: m.from, text: m.text, thread_id: m.thread_id, created_at: m.created_at })),
        { ...askA, trustedPeer: coordinatorPeer, expectedAskDigest: askA.askDigest },
      );
      expect(reduced).toEqual({ status: 'conflict' });

      // Poll 3: conflict reply is now visible in history -> must not spam duplicate conflict replies
      const p3 = await responder.pollOnce();
      expect(p3.answered).toBe(0);
      expect(p3.conflicts).toBe(0);
    });

    test('P7 #2 lookup lifecycle: overlapping retry reads committed answer independently of hung send ACK without duplicate send', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      // 2a) Exact Astra repro: committed ask + answer in history while send ACK hangs (waitBudgetMs=100 < callTimeoutMs=500)
      {
        const req: LookupRequest = { ...baseReq, requestId: 'req-p7-2a-overlap-hung-ack', expires: nowMs + 60_000 };
        const ask = buildAskEnvelope(req);
        const ans = buildAnswerEnvelope(ask, expected);
        const history: RelayHistoryMessage[] = [];
        let historyCalls = 0;
        let sendCalls = 0;
        const sendStarted = Promise.withResolvers<void>();
        const releaseAck = Promise.withResolvers<RelaySendResult>();

        const lookup = createAskContextLookup({
          transport: {
            async relayHistory() {
              historyCalls++;
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              sendCalls++;
              history.push({ id: 'p7-2a-ask', from: hostPeer, text, thread_id: null, created_at: null });
              history.push({ id: 'p7-2a-ans', from: coordinatorPeer, text: JSON.stringify(ans), thread_id: null, created_at: null });
              sendStarted.resolve();
              return await releaseAck.promise;
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 100,
          callTimeoutMs: 500,
          initialPollMs: 10,
          maxPollMs: 20,
          maxPollsPerCall: 8,
          now: () => nowMs,
        });

        const p1 = lookup(req);
        await sendStarted.promise;

        // Overlapping retry arrives while p1 is still waiting on the hung send ACK
        const p2 = lookup(req);
        expect(await p2).toEqual(expected);
        expect(sendCalls).toBe(1);
        expect(historyCalls).toBeGreaterThanOrEqual(2);

        expect(await p1).toEqual({ status: 'pending' });
        expect(sendCalls).toBe(1);
        releaseAck.resolve({ ok: true, id: 'late-ack-2a' });
      }

      // 2b) Overlapping retry arrives BEFORE answer is posted while send ACK hangs; answer lands mid-overlap -> resolves via poll with 1 send
      {
        const req: LookupRequest = { ...baseReq, requestId: 'req-p7-2b-overlap-poll', expires: nowMs + 60_000 };
        const ask = buildAskEnvelope(req);
        const ans = buildAnswerEnvelope(ask, expected);
        const history: RelayHistoryMessage[] = [];
        let sendCalls = 0;
        const sendStarted = Promise.withResolvers<void>();
        const releaseAck = Promise.withResolvers<RelaySendResult>();

        const lookup = createAskContextLookup({
          transport: {
            async relayHistory() {
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              sendCalls++;
              history.push({ id: 'p7-2b-ask', from: hostPeer, text, thread_id: null, created_at: null });
              sendStarted.resolve();
              return await releaseAck.promise;
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 120,
          callTimeoutMs: 500,
          initialPollMs: 10,
          maxPollMs: 15,
          maxPollsPerCall: 8,
          now: () => nowMs,
        });

        const ac1 = new AbortController();
        const p1 = lookup(req, { signal: ac1.signal });
        await sendStarted.promise;
        const p2 = lookup(req);
        await new Promise((r) => setTimeout(r, 15));
        expect(sendCalls).toBe(1);
        history.push({ id: 'p7-2b-ans', from: coordinatorPeer, text: JSON.stringify(ans), thread_id: null, created_at: null });
        expect(await p2).toEqual(expected);
        expect(sendCalls).toBe(1);
        ac1.abort(new Error('done-2b'));
        expect(await p1).toEqual({ status: 'pending' });
        releaseAck.resolve({ ok: true, id: 'late-ack-2b' });
      }

      // 2c) Overlapping retry during hung send whose ACK later returns credentials_masked -> returns unavailable without duplicate send
      {
        const req: LookupRequest = { ...baseReq, requestId: 'req-p7-2c-overlap-masked', expires: nowMs + 60_000 };
        let sendCalls = 0;
        const sendStarted = Promise.withResolvers<void>();
        const releaseAck = Promise.withResolvers<RelaySendResult>();

        const lookup = createAskContextLookup({
          transport: {
            async relayHistory() {
              return { messages: [] };
            },
            async relaySend() {
              sendCalls++;
              sendStarted.resolve();
              return await releaseAck.promise;
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 250,
          callTimeoutMs: 500,
          initialPollMs: 50,
          maxPollMs: 100,
          maxPollsPerCall: 4,
          now: () => nowMs,
        });

        const p1 = lookup(req);
        await sendStarted.promise;
        const p2 = lookup(req);
        await new Promise((r) => setTimeout(r, 15));
        releaseAck.resolve({ ok: true, id: 'masked-ack', credentials_masked: true });
        expect(await Promise.all([p1, p2])).toEqual([{ status: 'unavailable' }, { status: 'unavailable' }]);
        expect(sendCalls).toBe(1);
      }
    });

    test('P7 #3 responder lifecycle: expired conflict state is pruned before observing a fresh grant, with or without an intervening empty poll', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      const runArm = async (withEmptyPoll: boolean) => {
        let nowMs = CONTRACT_FIXTURE.nowMs;
        const bus = createFakeRelayBus({ maxReturned: 100 });
        const ask1 = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-3-expiry', question: baseReq.question, expires: nowMs + 10_000 });
        const ask2 = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-3-expiry', question: 'Conflicting question for req-p7-3', expires: nowMs + 10_000 });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(ask1), thread_id: null, created_at: null });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(ask2), thread_id: null, created_at: null });

        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });

        // Poll 1: conflicting asks emit conflict
        const r1 = await responder.pollOnce();
        expect(r1.conflicts).toBe(1);
        expect(r1.answered).toBe(1);
        const firstResult = reduceAnswerMessages(
          bus.messages.map((m) => ({ id: m.id, from: m.from, text: m.text, thread_id: m.thread_id, created_at: m.created_at })),
          { ...ask1, trustedPeer: coordinatorPeer, expectedAskDigest: ask1.askDigest },
        );

        // Advance past expiry and clear scrolled-out history
        nowMs += 15_000;
        bus.messages.length = 0;

        if (withEmptyPoll) {
          const empty = await responder.pollOnce();
          expect(empty.seen).toBe(0);
          expect(empty.answered).toBe(0);
        }

        // Fresh grant arrives on the same requestId after prior grants expired and history cleared
        const freshAsk = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-3-expiry', question: baseReq.question, expires: nowMs + 60_000 });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(freshAsk), thread_id: null, created_at: null });

        const r2 = await responder.pollOnce();
        expect(r2.conflicts).toBe(0);
        expect(r2.answered).toBe(1);
        const secondResult = reduceAnswerMessages(
          bus.messages.map((m) => ({ id: m.id, from: m.from, text: m.text, thread_id: m.thread_id, created_at: m.created_at })),
          { ...freshAsk, trustedPeer: coordinatorPeer, expectedAskDigest: freshAsk.askDigest },
        );
        return { firstResult, secondResult };
      };

      const withoutEmptyPoll = await runArm(false);
      const withEmptyPoll = await runArm(true);
      expect(withoutEmptyPoll.firstResult).toEqual({ status: 'conflict' });
      expect(withEmptyPoll.firstResult).toEqual({ status: 'conflict' });
      expect(withoutEmptyPoll.secondResult).toEqual(expected);
      expect(withEmptyPoll.secondResult).toEqual(expected);

      // Also verify an answer-only observation (initially Infinity expiry) becomes bounded once a live conflicting ask arrives and prunes cleanly on expiry without empty poll
      {
        let nowMs = CONTRACT_FIXTURE.nowMs;
        const bus = createFakeRelayBus({ maxReturned: 100 });
        const askA = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-3-inf-bound', question: baseReq.question, expires: nowMs + 5_000 });
        const ansA = buildAnswerEnvelope(askA, expected);
        bus.pushRaw({ from: coordinatorPeer, to: hostPeer, text: JSON.stringify(ansA), thread_id: null, created_at: null });

        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });

        // Poll 1 sees only ansA (no live ask in history)
        await responder.pollOnce();

        // Poll 2 sees conflicting live askB (expires nowMs + 5s) -> conflict emitted, expiry bounded to nowMs + 5s
        const askB = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-3-inf-bound', question: 'Conflicting B after answer-only', expires: nowMs + 5_000 });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askB), thread_id: null, created_at: null });
        const r2 = await responder.pollOnce();
        expect(r2.conflicts).toBe(1);

        // Advance past nowMs + 5s, clear scrolled-out history, submit fresh grant with NO empty poll -> must answer cleanly
        nowMs += 10_000;
        bus.messages.length = 0;
        const fresh = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-3-inf-bound', question: baseReq.question, expires: nowMs + 60_000 });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(fresh), thread_id: null, created_at: null });
        const r3 = await responder.pollOnce();
        expect(r3.conflicts).toBe(0);
        expect(r3.answered).toBe(1);
        const res = reduceAnswerMessages(
          bus.messages.map((m) => ({ id: m.id, from: m.from, text: m.text, thread_id: m.thread_id, created_at: m.created_at })),
          { ...fresh, trustedPeer: coordinatorPeer, expectedAskDigest: fresh.askDigest },
        );
        expect(res).toEqual(expected);
      }
    });

    test('P7 #4 combined deterministic schedule: deferred conflict over old success, expiry rollover without empty poll, and overlapping hung-ACK retries', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      let nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      // Part A: Responder schedule interleaving P7 #1 + P7 #3 + unrelated normal traffic under maxResponsesPerPoll=1
      const bus = createFakeRelayBus({ maxReturned: 100 });
      const askA = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-4-key1', question: baseReq.question, expires: nowMs + 10_000 });
      const ansA = buildAnswerEnvelope(askA, expected);
      const askB = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-4-key1', question: 'Short conflicting B in schedule', expires: nowMs + 1_000 });
      const askNormal = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-4-normal', question: baseReq.question, expires: nowMs + 500 });

      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askA), thread_id: null, created_at: null });
      bus.pushRaw({ from: coordinatorPeer, to: hostPeer, text: JSON.stringify(ansA), thread_id: null, created_at: null });
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askB), thread_id: null, created_at: null });
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askNormal), thread_id: null, created_at: null });

      const responder = createAskContextResponder({
        transport: bus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        maxResponsesPerPoll: 1,
        now: () => nowMs,
      });

      // Step 1: urgent normal ask served first; key1 conflict deferred
      const s1 = await responder.pollOnce();
      expect(s1.answered).toBe(1);
      expect(s1.conflicts).toBe(0);

      // Step 2: short askB expires; key1 conflict MUST still override ansA
      nowMs += 2_000;
      const s2 = await responder.pollOnce();
      expect(s2.conflicts).toBe(1);
      expect(s2.answered).toBe(1);

      // Step 3: key1's longest grant (nowMs + 10s from start) expires and old history scrolls out; fresh grant with NO empty poll MUST answer
      nowMs += 12_000;
      bus.messages.length = 0;
      const freshKey1 = buildAskEnvelope({ ...baseReq, requestId: 'req-p7-4-key1', question: baseReq.question, expires: nowMs + 60_000 });
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(freshKey1), thread_id: null, created_at: null });
      const s3 = await responder.pollOnce();
      expect(s3.conflicts).toBe(0);
      expect(s3.answered).toBe(1);
      expect(reduceAnswerMessages(
        bus.messages.map((m) => ({ id: m.id, from: m.from, text: m.text, thread_id: m.thread_id, created_at: m.created_at })),
        { ...freshKey1, trustedPeer: coordinatorPeer, expectedAskDigest: freshKey1.askDigest },
      )).toEqual(expected);

      // Part B: Lookup schedule with hung ACK + 2 overlapping retries reading committed answer immediately with 1 send total
      const lookupHistory: RelayHistoryMessage[] = [];
      let sendCalls = 0;
      let historyCalls = 0;
      const hungReq: LookupRequest = { ...baseReq, requestId: 'req-p7-4-hung-ack', expires: nowMs + 60_000 };
      const hungAsk = buildAskEnvelope(hungReq);
      const hungAns = buildAnswerEnvelope(hungAsk, expected);
      const sendStarted = Promise.withResolvers<void>();
      const releaseAck = Promise.withResolvers<RelaySendResult>();

      const lookup = createAskContextLookup({
        transport: {
          async relayHistory() {
            historyCalls++;
            return { messages: [...lookupHistory] };
          },
          async relaySend({ text }) {
            sendCalls++;
            lookupHistory.push({ id: 'p7-4-ask', from: hostPeer, text, thread_id: null, created_at: null });
            lookupHistory.push({ id: 'p7-4-ans', from: coordinatorPeer, text: JSON.stringify(hungAns), thread_id: null, created_at: null });
            sendStarted.resolve();
            return await releaseAck.promise;
          },
        },
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 100,
        callTimeoutMs: 500,
        initialPollMs: 10,
        maxPollMs: 15,
        maxPollsPerCall: 8,
        now: () => nowMs,
      });

      const pFirst = lookup(hungReq);
      await sendStarted.promise;
      const [rOverlap1, rOverlap2] = await Promise.all([lookup(hungReq), lookup(hungReq)]);
      expect(rOverlap1).toEqual(expected);
      expect(rOverlap2).toEqual(expected);
      expect(sendCalls).toBe(1);
      expect(historyCalls).toBeGreaterThanOrEqual(2);
      expect(await pFirst).toEqual({ status: 'pending' });
      expect(sendCalls).toBe(1);
      releaseAck.resolve({ ok: true, id: 'late-ack-p7-4' });
    });

    test('P8 #1 reference model & generated matrix: expired conflict evidence cannot resurrect across intervening polls, eviction, renewal, or cold replay', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      // Small independent reference oracle for a single correlation key's responder lifecycle.
      // Rules (derived solely from protocol invariants, sharing zero implementation with responder.mjs):
      //  1. While any observed ask in the active epoch is unexpired (now < epochMaxExpires), all seen digests & conflicts persist even if replies scroll out.
      //  2. Once now >= epochMaxExpires, the epoch is expired: intervening polls that still see old replies in history MUST NOT resurrect or extend expiry to Infinity.
      //  3. Once expired AND old replies have scrolled out of history, a fresh grant starts a clean epoch and answers normally (whether or not empty polls ran).
      //  4. An orphan conflict reply seen with no live ask and no live epoch never creates an unbounded conflict record once it scrolls out.
      //  5. Grant renewal (same digest before expiry) extends epochMaxExpires cleanly without inducing conflict.
      interface RefEpoch {
        digest: string | null;
        conflicted: boolean;
        maxExpires: number;
      }
      class ResponderKeyReferenceModel {
        private epoch: RefEpoch | null = null;

        stepPoll(
          now: number,
          visibleMessages: readonly RelayHistoryMessage[],
          keyWireId: string,
        ): { expectConflict: boolean; expectAnswer: boolean; expectStatus: 'answered' | 'conflict' | null } {
          let histConflict = false;
          const histAnswerDigests = new Set<string>();
          const liveAskDigests = new Set<string>();
          let liveMaxExpires = 0;
          let expiredAskSeen = false;
          let expiredMaxExpires = 0;

          for (const msg of visibleMessages) {
            const env = parseWireEnvelope(msg.text);
            if (!env || env.requestId !== keyWireId) continue;
            if (msg.from === coordinatorPeer && env.kind === 'answer') {
              if (typeof env.askDigest === 'string') histAnswerDigests.add(env.askDigest);
              if (env.status === 'conflict') histConflict = true;
            }
            if (msg.from === hostPeer && env.kind === 'ask' && typeof env.expires === 'number' && typeof env.askDigest === 'string') {
              const reqCandidate = {
                job: env.job,
                worker: env.worker,
                requestId: env.requestId,
                revision: env.targetRevision,
                question: env.question,
                reason: env.reason,
                ...(env.inReplyTo === undefined ? {} : { inReplyTo: env.inReplyTo }),
                expires: env.expires,
              };
              if (!validateLookupRequest(reqCandidate) || computeAskDigest(reqCandidate) !== env.askDigest) continue;
              if (reqCandidate.expires > now) {
                liveAskDigests.add(env.askDigest);
                if (reqCandidate.expires > liveMaxExpires) liveMaxExpires = reqCandidate.expires;
              } else {
                expiredAskSeen = true;
                if (reqCandidate.expires > expiredMaxExpires) expiredMaxExpires = reqCandidate.expires;
              }
            }
          }

          const hasLiveAsk = liveAskDigests.size > 0;
          const hasHistAnswer = histConflict || histAnswerDigests.size > 0;

          if (this.epoch && this.epoch.maxExpires <= now) {
            if (hasLiveAsk || !hasHistAnswer) {
              this.epoch = null;
            } else {
              // Expired epoch with lingering old reply in history: remain expired, never resurrect.
              return { expectConflict: false, expectAnswer: false, expectStatus: null };
            }
          }

          if (hasLiveAsk) {
            if (!this.epoch) {
              const allDigests = new Set<string>([...histAnswerDigests, ...liveAskDigests]);
              const firstDigest = [...histAnswerDigests, ...liveAskDigests][0] ?? null;
              this.epoch = {
                digest: firstDigest,
                conflicted: histConflict || allDigests.size > 1,
                maxExpires: liveMaxExpires,
              };
            } else {
              if (!Number.isFinite(this.epoch.maxExpires) || liveMaxExpires > this.epoch.maxExpires) {
                this.epoch.maxExpires = liveMaxExpires;
              }
              if (histConflict) this.epoch.conflicted = true;
              for (const d of [...histAnswerDigests, ...liveAskDigests]) {
                if (this.epoch.digest === null) this.epoch.digest = d;
                else if (this.epoch.digest !== d) this.epoch.conflicted = true;
              }
            }
          } else if (hasHistAnswer) {
            // No live ask: orphan conflict reply or expired-ask-accompanied reply never resurrects to Infinity.
            if (this.epoch && this.epoch.maxExpires > now) {
              if (histConflict) this.epoch.conflicted = true;
              for (const d of histAnswerDigests) {
                if (this.epoch.digest === null) this.epoch.digest = d;
                else if (this.epoch.digest !== d) this.epoch.conflicted = true;
              }
            } else if (!this.epoch && !histConflict && histAnswerDigests.size === 1) {
              const [onlyDigest] = [...histAnswerDigests];
              this.epoch = {
                digest: onlyDigest ?? null,
                conflicted: false,
                maxExpires: expiredAskSeen ? expiredMaxExpires : Infinity,
              };
            }
            return { expectConflict: false, expectAnswer: false, expectStatus: null };
          } else {
            return { expectConflict: false, expectAnswer: false, expectStatus: null };
          }

          if (histConflict) {
            return { expectConflict: false, expectAnswer: false, expectStatus: null };
          }
          if (this.epoch.conflicted) {
            return { expectConflict: true, expectAnswer: true, expectStatus: 'conflict' };
          }
          const unanswered = [...liveAskDigests].some((d) => !histAnswerDigests.has(d));
          if (unanswered) {
            return { expectConflict: false, expectAnswer: true, expectStatus: 'answered' };
          }
          return { expectConflict: false, expectAnswer: false, expectStatus: null };
        }
      }

      // Seeded deterministic PRNG (Mulberry32)
      const makeRng = (seed: number) => {
        let s = seed >>> 0;
        return () => {
          s = (s + 0x6d2b79f5) >>> 0;
          let t = Math.imul(s ^ (s >>> 15), 1 | s);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
      };

      const checkPollMatchesModel = async (
        label: string,
        now: number,
        bus: ReturnType<typeof createFakeRelayBus>,
        responder: ReturnType<typeof createAskContextResponder>,
        model: ResponderKeyReferenceModel,
        wireId: string,
      ) => {
        const visible = bus.messages.slice(-100).map((m) => ({
          id: m.id,
          from: m.from,
          text: m.text,
          thread_id: m.thread_id,
          created_at: m.created_at,
        }));
        const expectedStep = model.stepPoll(now, visible, wireId);
        const beforeSends = bus.sends.filter((s) => s.sender === coordinatorPeer).length;
        const actual = await responder.pollOnce();
        const afterSends = bus.sends.filter((s) => s.sender === coordinatorPeer);
        const emitted = afterSends.slice(beforeSends);

        expect({ label, answered: actual.answered, conflicts: actual.conflicts }).toEqual({
          label,
          answered: expectedStep.expectAnswer ? 1 : 0,
          conflicts: expectedStep.expectConflict ? 1 : 0,
        });
        if (expectedStep.expectStatus !== null) {
          expect(emitted.length).toBe(1);
          const env = parseWireEnvelope(emitted[0]!.args.text);
          if (expectedStep.expectStatus === 'conflict') {
            expect({ label, status: env?.status }).toEqual({ label, status: 'conflict' });
          } else {
            expect({ label, nonConflict: env?.status === 'answered' || env?.status === 'unavailable' }).toEqual({
              label,
              nonConflict: true,
            });
          }
        } else {
          expect(emitted.length).toBe(0);
        }
      };

      // A) Exhaustive cartesian matrix covering P8 #1 exact & neighboring event orderings:
      //    epochMode x interveningPollsAfterExpiryWhileReplyVisible x expiredAsksStillVisible x evictionMode x postEvictionEmptyPolls x freshDigestKind
      const epochModes = ['conflict_pair', 'answer_then_conflict', 'single_then_renew', 'renew_then_conflict'] as const;
      const interveningCounts = [0, 1, 3] as const;
      const evictionModes = ['scroll_noise_105', 'clear_history'] as const;
      const postEvictionEmptyCounts = [0, 1] as const;
      const freshDigestKinds = ['same_as_orig', 'distinct_fresh'] as const;

      let scheduleIdx = 0;
      for (const epochMode of epochModes) {
        for (const interveningPolls of interveningCounts) {
          for (const evictionMode of evictionModes) {
            for (const postEmptyPolls of postEvictionEmptyCounts) {
              for (const freshDigestKind of freshDigestKinds) {
                scheduleIdx++;
                const reqId = 'req-p8-m1-' + scheduleIdx;
                let nowMs = CONTRACT_FIXTURE.nowMs;
                const bus = createFakeRelayBus({ maxReturned: 100 });
                const responder = createAskContextResponder({
                  transport: bus.transportFor(coordinatorPeer),
                  hostPeer,
                  selfPeer: coordinatorPeer,
                  approvedIndex: CONTRACT_FIXTURE.approvedIndex,
                  now: () => nowMs,
                });
                const model = new ResponderKeyReferenceModel();
                const askOrig = buildAskEnvelope({ ...baseReq, requestId: reqId, question: baseReq.question, expires: nowMs + 10_000 });
                const askConflict = buildAskEnvelope({ ...baseReq, requestId: reqId, question: 'Conflicting payload ' + scheduleIdx, expires: nowMs + 10_000 });
                const wireId = askOrig.requestId;
                const tag = epochMode + '/int=' + interveningPolls + '/evict=' + evictionMode + '/empty=' + postEmptyPolls + '/fresh=' + freshDigestKind;

                let epochEnd = nowMs + 10_000;
                if (epochMode === 'conflict_pair') {
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askOrig), thread_id: null, created_at: null });
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askConflict), thread_id: null, created_at: null });
                  await checkPollMatchesModel(tag + ':p1', nowMs, bus, responder, model, wireId);
                } else if (epochMode === 'answer_then_conflict') {
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askOrig), thread_id: null, created_at: null });
                  await checkPollMatchesModel(tag + ':p1-ans', nowMs, bus, responder, model, wireId);
                  nowMs += 2_000;
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askConflict), thread_id: null, created_at: null });
                  await checkPollMatchesModel(tag + ':p2-conf', nowMs, bus, responder, model, wireId);
                } else if (epochMode === 'single_then_renew') {
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askOrig), thread_id: null, created_at: null });
                  await checkPollMatchesModel(tag + ':p1-orig', nowMs, bus, responder, model, wireId);
                  nowMs += 4_000;
                  epochEnd = CONTRACT_FIXTURE.nowMs + 25_000;
                  const renewed = buildAskEnvelope({ ...baseReq, requestId: reqId, question: baseReq.question, expires: epochEnd });
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(renewed), thread_id: null, created_at: null });
                  await checkPollMatchesModel(tag + ':p2-renew', nowMs, bus, responder, model, wireId);
                } else {
                  // renew_then_conflict: grant renewed to +25s, then short conflicting ask (+12s) arrives -> active conflict must survive +12s expiry until +25s!
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(askOrig), thread_id: null, created_at: null });
                  await checkPollMatchesModel(tag + ':p1-orig', nowMs, bus, responder, model, wireId);
                  nowMs += 3_000;
                  epochEnd = CONTRACT_FIXTURE.nowMs + 25_000;
                  const renewed = buildAskEnvelope({ ...baseReq, requestId: reqId, question: baseReq.question, expires: epochEnd });
                  const shortConf = buildAskEnvelope({ ...baseReq, requestId: reqId, question: 'Short conflict ' + scheduleIdx, expires: CONTRACT_FIXTURE.nowMs + 12_000 });
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(renewed), thread_id: null, created_at: null });
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(shortConf), thread_id: null, created_at: null });
                  await checkPollMatchesModel(tag + ':p2-conf', nowMs, bus, responder, model, wireId);
                  // Active conflict preservation check at +15s (short conflict expired, renewed +25s grant STILL live, conflict reply scrolled out!)
                  nowMs = CONTRACT_FIXTURE.nowMs + 15_000;
                  for (let n = 0; n < 105; n += 1) {
                    bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: 'mid-evict-' + n, thread_id: null, created_at: null });
                  }
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(renewed), thread_id: null, created_at: null });
                  await checkPollMatchesModel(tag + ':p3-active-conflict-preserved', nowMs, bus, responder, model, wireId);
                }

                // Advance clock strictly past epochEnd while old reply STILL sits in history!
                nowMs = epochEnd + 2_000;
                for (let k = 0; k < interveningPolls; k += 1) {
                  nowMs += 500;
                  await checkPollMatchesModel(tag + ':intervening-' + k, nowMs, bus, responder, model, wireId);
                }

                // Now evict old reply from history
                if (evictionMode === 'scroll_noise_105') {
                  for (let n = 0; n < 105; n += 1) {
                    bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: 'scroll-' + n, thread_id: null, created_at: null });
                  }
                } else {
                  bus.messages.length = 0;
                }

                for (let e = 0; e < postEmptyPolls; e += 1) {
                  nowMs += 500;
                  await checkPollMatchesModel(tag + ':post-empty-' + e, nowMs, bus, responder, model, wireId);
                }

                // Fresh post-expiry grant arrives -> MUST answer cleanly (never resurrected conflict!)
                nowMs += 1_000;
                const freshQuestion = freshDigestKind === 'same_as_orig'
                  ? baseReq.question
                  : baseReq.question + ' '; // distinct digest on same question words -> still matches approvedIndex!
                const freshAsk = buildAskEnvelope({
                  ...baseReq,
                  requestId: reqId,
                  question: freshQuestion,
                  expires: nowMs + 60_000,
                });
                bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(freshAsk), thread_id: null, created_at: null });
                await checkPollMatchesModel(tag + ':fresh-grant', nowMs, bus, responder, model, wireId);
                const reduced = reduceAnswerMessages(
                  bus.messages.slice(-100).map((m) => ({ id: m.id, from: m.from, text: m.text, thread_id: m.thread_id, created_at: m.created_at })),
                  { ...freshAsk, trustedPeer: coordinatorPeer, expectedAskDigest: freshAsk.askDigest },
                );
                expect({ tag, reduced }).toEqual({ tag, reduced: expected });
              }
            }
          }
        }
      }
      expect(scheduleIdx).toBe(96);

      // B) Cold-start / evicted-table orphan conflict reply in history -> scrolls out -> fresh grant MUST answer cleanly (no Infinity resurrection)!
      {
        let nowMs = CONTRACT_FIXTURE.nowMs;
        const bus = createFakeRelayBus({ maxReturned: 100 });
        const staleAsk = buildAskEnvelope({ ...baseReq, requestId: 'req-p8-orphan-conflict', expires: nowMs + 5_000 });
        const staleConflictAns = buildAnswerEnvelope(staleAsk, { status: 'conflict' });
        bus.pushRaw({ from: coordinatorPeer, to: hostPeer, text: JSON.stringify(staleConflictAns), thread_id: null, created_at: null });
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });
        const model = new ResponderKeyReferenceModel();
        await checkPollMatchesModel('orphan-conflict:p1', nowMs, bus, responder, model, staleAsk.requestId);
        for (let n = 0; n < 105; n += 1) {
          bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: 'orphan-scroll-' + n, thread_id: null, created_at: null });
        }
        nowMs += 10_000;
        const freshAsk = buildAskEnvelope({ ...baseReq, requestId: 'req-p8-orphan-conflict', expires: nowMs + 60_000 });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(freshAsk), thread_id: null, created_at: null });
        await checkPollMatchesModel('orphan-conflict:p2-fresh', nowMs, bus, responder, model, staleAsk.requestId);
      }

      // C) Deterministic seeded PRNG multi-epoch event fuzzer (24 random 18-step event sequences verified step-by-step against independent reference model)
      const rng = makeRng(0x5038_4d31);
      for (let seedRun = 0; seedRun < 24; seedRun += 1) {
        let nowMs = CONTRACT_FIXTURE.nowMs;
        const reqId = 'req-p8-fuzz-' + seedRun;
        const bus = createFakeRelayBus({ maxReturned: 100 });
        const responder = createAskContextResponder({
          transport: bus.transportFor(coordinatorPeer),
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          now: () => nowMs,
        });
        const model = new ResponderKeyReferenceModel();
        const wireId = buildAskEnvelope({ ...baseReq, requestId: reqId, expires: nowMs + 1000 }).requestId;
        const questions = [baseReq.question, baseReq.question + ' ', 'Unrelated conflict query ' + seedRun];

        for (let step = 0; step < 18; step += 1) {
          const op = Math.floor(rng() * 6);
          if (op === 0) {
            // Advance time small (within active epoch)
            nowMs += 1_000 + Math.floor(rng() * 3_000);
          } else if (op === 1) {
            // Advance time large (crosses expiry)
            nowMs += 20_000 + Math.floor(rng() * 30_000);
          } else if (op === 2) {
            // Submit a live ask (possibly renewal or conflict)
            const q = questions[Math.floor(rng() * questions.length)]!;
            const ttl = (1 + Math.floor(rng() * 15)) * 1_000;
            const ask = buildAskEnvelope({ ...baseReq, requestId: reqId, question: q, expires: nowMs + ttl });
            bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(ask), thread_id: null, created_at: null });
          } else if (op === 3) {
            // Scroll out old history with 105 noise messages
            for (let n = 0; n < 105; n += 1) {
              bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: 'fuzz-noise-' + step + '-' + n, thread_id: null, created_at: null });
            }
          } else if (op === 4) {
            // Push 50 messages (partial scroll)
            for (let n = 0; n < 50; n += 1) {
              bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: 'fuzz-part-' + step + '-' + n, thread_id: null, created_at: null });
            }
          }
          // Poll on every step (incl. op === 5 pure intervening poll)
          await checkPollMatchesModel('fuzz-' + seedRun + '-s' + step, nowMs, bus, responder, model, wireId);
        }
      }
    });

    test('P8 #2/#4/#5 reference model & generated matrix: withheld/masked sends never collapse to unresolved transport, unstarted flights clean up, and hung sends keep O(1) listeners', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      // Independent reference oracle for lookup outcomes given send result, timing window, and history answer presence
      type SendKind = 'withheld' | 'credentials_masked' | 'ok_false_withheld' | 'ok_false_masked' | 'ok_true' | 'ok_false' | 'reject';
      type TimingPoint =
        | 'immediate'
        | 'during_reconcile_history'
        | 'during_reconcile_history_throws'
        | 'during_poll_sleep'
        | 'during_final_poll_history'
        | 'during_poll_history_throws'
        | 'during_overlap_initial_history';

      const isTerminalUnavailableKind = (k: SendKind) =>
        k === 'withheld' || k === 'credentials_masked' || k === 'ok_false_withheld' || k === 'ok_false_masked';

      const sendPayloadFor = (k: SendKind): RelaySendResult => {
        if (k === 'withheld') return { ok: true, withheld: true };
        if (k === 'credentials_masked') return { ok: true, credentials_masked: true };
        if (k === 'ok_false_withheld') return { ok: false, withheld: true };
        if (k === 'ok_false_masked') return { ok: false, credentials_masked: true };
        if (k === 'ok_true') return { ok: true, id: 'msg-ok' };
        return { ok: false };
      };

      const expectedLookupByModel = (kind: SendKind, timing: TimingPoint, answerInHistory: boolean): LookupResult => {
        if (answerInHistory && timing !== 'during_reconcile_history_throws' && timing !== 'during_poll_history_throws') {
          return expected;
        }
        if (isTerminalUnavailableKind(kind)) return { status: 'unavailable' };
        return { status: 'pending' };
      };

      // A) Exhaustive timing x sendKind x historyAnswer matrix (covering P8 #2 exact repro + all neighboring race windows)
      const sendKinds: readonly SendKind[] = [
        'withheld', 'credentials_masked', 'ok_false_withheld', 'ok_false_masked', 'ok_true', 'ok_false', 'reject',
      ];
      const timingPoints: readonly TimingPoint[] = [
        'immediate',
        'during_reconcile_history',
        'during_reconcile_history_throws',
        'during_poll_sleep',
        'during_final_poll_history',
        'during_poll_history_throws',
        'during_overlap_initial_history',
      ];
      let casesChecked = 0;

      for (const kind of sendKinds) {
        for (const timing of timingPoints) {
          for (const answerInHistory of [false, true] as const) {
            if (timing === 'immediate' && answerInHistory) continue; // read-before-send already returns history answer without sending
            if (timing === 'during_overlap_initial_history' && !isTerminalUnavailableKind(kind)) continue;
            casesChecked++;

            const req: LookupRequest = {
              ...baseReq,
              requestId: 'req-p8-m2-' + casesChecked,
              expires: nowMs + 60_000,
            };
            const ask = buildAskEnvelope(req);
            const ans = buildAnswerEnvelope(ask, expected);
            const settleSend = Promise.withResolvers<RelaySendResult>();
            const sendStarted = Promise.withResolvers<void>();
            const triggerSettle = () => {
              if (kind === 'reject') settleSend.reject(new Error('transport-err'));
              else settleSend.resolve(sendPayloadFor(kind));
            };

            let historyCalls = 0;
            let sendCalls = 0;
            const lookup = createAskContextLookup({
              transport: {
                async relayHistory() {
                  historyCalls++;
                  if (timing === 'during_reconcile_history' && historyCalls === 2) {
                    // Send settles WHILE reconciliation history read is in flight (exact P8 #2 window!)
                    triggerSettle();
                    await new Promise((r) => setTimeout(r, 8));
                    return {
                      messages: answerInHistory
                        ? [{ id: 'a-rec', from: coordinatorPeer, text: JSON.stringify(ans), thread_id: null, created_at: null }]
                        : [],
                    };
                  }
                  if (timing === 'during_reconcile_history_throws' && historyCalls === 2) {
                    triggerSettle();
                    await new Promise((r) => setTimeout(r, 8));
                    throw new Error('reconcile-history-failed');
                  }
                  if (timing === 'during_poll_sleep' && historyCalls >= 3 && answerInHistory) {
                    return { messages: [{ id: 'a-poll', from: coordinatorPeer, text: JSON.stringify(ans), thread_id: null, created_at: null }] };
                  }
                  if (timing === 'during_final_poll_history' && historyCalls === 3) {
                    // Send settles WHILE the final poll's relayHistory read (pollsUsed === maxPollsPerCall = 1) is in flight!
                    triggerSettle();
                    await new Promise((r) => setTimeout(r, 8));
                    return {
                      messages: answerInHistory
                        ? [{ id: 'a-final-poll', from: coordinatorPeer, text: JSON.stringify(ans), thread_id: null, created_at: null }]
                        : [],
                    };
                  }
                  if (timing === 'during_poll_history_throws' && historyCalls === 3) {
                    triggerSettle();
                    await new Promise((r) => setTimeout(r, 8));
                    throw new Error('poll-history-failed');
                  }
                  if (timing === 'during_overlap_initial_history' && historyCalls === 2) {
                    triggerSettle();
                    await new Promise((r) => setTimeout(r, 8));
                    return {
                      messages: answerInHistory
                        ? [{ id: 'a-ov', from: coordinatorPeer, text: JSON.stringify(ans), thread_id: null, created_at: null }]
                        : [],
                    };
                  }
                  return { messages: [] };
                },
                async relaySend() {
                  sendCalls++;
                  sendStarted.resolve();
                  if (timing === 'immediate') {
                    if (kind === 'reject') throw new Error('immediate-reject');
                    return sendPayloadFor(kind);
                  }
                  if (timing === 'during_poll_sleep') {
                    // Timeout at callTimeoutMs (15ms), stay unsettled through reconcile history, settle during waitPoll sleep
                    setTimeout(() => triggerSettle(), 32);
                  }
                  return await settleSend.promise;
                },
              },
              coordinatorPeer,
              selfPeer: hostPeer,
              callTimeoutMs: timing === 'immediate' || timing === 'during_overlap_initial_history' ? 200 : 15,
              waitBudgetMs: 120,
              initialPollMs: 12,
              maxPollMs: 20,
              maxPollsPerCall: timing === 'during_final_poll_history' ? 1 : (timing === 'during_reconcile_history' && kind === 'withheld' && !answerInHistory ? 0 : 3),
              now: () => nowMs,
            });

            let result: LookupResult;
            if (timing === 'during_overlap_initial_history') {
              const p1 = lookup(req);
              await sendStarted.promise;
              const p2 = lookup(req);
              const [r1, r2] = await Promise.all([p1, p2]);
              result = r2;
              expect({ kind, timing, answerInHistory, r1 }).toEqual({
                kind,
                timing,
                answerInHistory,
                r1: answerInHistory ? { status: 'unavailable' } : { status: 'unavailable' },
              });
            } else {
              result = await lookup(req);
            }

            const expectedOutcome = expectedLookupByModel(kind, timing, answerInHistory);
            expect({ kind, timing, answerInHistory, result }).toEqual({
              kind,
              timing,
              answerInHistory,
              result: expectedOutcome,
            });
            expect(sendCalls).toBeGreaterThanOrEqual(1);
            // Clean up any unsettled deferred promise
            settleSend.resolve({ ok: true, id: 'cleanup' });
          }
        }
      }
      expect(casesChecked).toBeGreaterThanOrEqual(65);

      // B) P8 #5 structural bound: never-settling hung send attaches O(1) .then() handlers across 50 retries x 8 polls (NEVER scaling with polls!)
      {
        const req: LookupRequest = { ...baseReq, requestId: 'req-p8-5-listener-bound', expires: nowMs + 60_000 };
        const hung = Promise.withResolvers<RelaySendResult>();
        let thenAttachments = 0;
        const origThen = hung.promise.then.bind(hung.promise);
        hung.promise.then = ((...args: Parameters<Promise<RelaySendResult>['then']>) => {
          thenAttachments++;
          return origThen(...args);
        }) as typeof hung.promise.then;

        const lookup = createAskContextLookup({
          transport: {
            async relayHistory() {
              return { messages: [] };
            },
            relaySend() {
              return hung.promise;
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          callTimeoutMs: 5,
          waitBudgetMs: 25,
          initialPollMs: 1,
          maxPollMs: 2,
          maxPollsPerCall: 8,
          sleep: async () => {},
          now: () => nowMs,
        });

        for (let retry = 0; retry < 50; retry += 1) {
          expect(await lookup(req)).toEqual({ status: 'pending' });
        }
        // Must remain constant O(1) (at most boundedCall + trackActiveSend = 2), NOT 400+!
        expect(thenAttachments).toBeLessThanOrEqual(3);
        hung.resolve({ ok: true, id: 'late-release' });
      }

      // C) P8 #4 structural cleanup: deadline crossing between active() and flight.join() never leaves a dead unstarted flight pinned
      {
        let ticks = 0;
        let mode: 'cross_at_join' | 'normal' = 'cross_at_join';
        const history: RelayHistoryMessage[] = [];
        let histCalls = 0;
        const lookup = createAskContextLookup({
          transport: {
            async relayHistory() {
              histCalls++;
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              const parsed = JSON.parse(text);
              const ans = buildAnswerEnvelope(parsed, expected);
              history.push({ id: 'a-join-ok', from: coordinatorPeer, text: JSON.stringify(ans), thread_id: null, created_at: null });
              return { ok: true, id: 'ok-join' };
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          waitBudgetMs: 100,
          callTimeoutMs: 100,
          initialPollMs: 5,
          maxPollMs: 10,
          now: () => {
            if (mode === 'cross_at_join') {
              ticks++;
              // 1: start, 2: active() before isOutOfScope, 3: while(active()), 4: flight.join() -> cross deadline!
              return ticks >= 4 ? nowMs + 200 : nowMs;
            }
            return nowMs;
          },
        });

        for (let i = 0; i < 40; i += 1) {
          ticks = 0;
          const req: LookupRequest = { ...baseReq, requestId: 'req-p8-4-join-' + i, expires: nowMs + 100 };
          expect(await lookup(req)).toEqual({ status: 'pending' });
        }
        expect(histCalls).toBe(0);

        // Immediately reusing the exact same key under a healthy clock must NOT be wedged by an unstarted flight
        mode = 'normal';
        const healthyReq: LookupRequest = { ...baseReq, requestId: 'req-p8-4-join-0', expires: nowMs + 60_000 };
        expect(await lookup(healthyReq)).toEqual(expected);
        expect(histCalls).toBeGreaterThanOrEqual(1);
      }
    });

    test('P8 #3 reference scheduler & generated arrival matrix: continuously eligible short-deadline asks receive bounded service under sustained later-deadline arrivals', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;

      // Independent EDF-untried / LRU-attempted reference scheduler oracle
      const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
      interface SchedItem {
        wireId: string;
        expires: number;
        askDigest: string;
        attemptedSeq: number;
      }
      const referenceOrder = (items: readonly SchedItem[]) => {
        const untried = items
          .filter((x) => x.attemptedSeq === 0)
          .sort((a, b) => a.expires - b.expires || cmp(a.wireId, b.wireId) || cmp(a.askDigest, b.askDigest));
        const tried = items
          .filter((x) => x.attemptedSeq > 0)
          .sort((a, b) => a.attemptedSeq - b.attemptedSeq || a.expires - b.expires || cmp(a.wireId, b.wireId));
        return [...untried, ...tried];
      };

      // A) Exact P8 #3 repro + generalized matrix across cap={1,2}, warmupCounts={1,3}, arrivalRates={1,2}, urgentOffsets & IDs (< and > warmup)
      for (const cap of [1, 2] as const) {
        for (const warmupCount of [1, 3] as const) {
          for (const arrivalPerPoll of [1, 2] as const) {
            for (const urgentIdPrefix of ['aaa-urgent-', 'zzz-urgent-'] as const) {
              let nowMs = CONTRACT_FIXTURE.nowMs;
              const bus = createFakeRelayBus({ maxReturned: 100 });
              const responder = createAskContextResponder({
                transport: bus.transportFor(coordinatorPeer),
                hostPeer,
                selfPeer: coordinatorPeer,
                approvedIndex: CONTRACT_FIXTURE.approvedIndex,
                maxResponsesPerPoll: cap,
                now: () => nowMs,
              });

              // Warmup with long-deadline (60s) asks
              for (let w = 0; w < warmupCount; w += 1) {
                const warmAsk = buildAskEnvelope({
                  ...baseReq,
                  requestId: 'mmm-warm-' + w,
                  expires: nowMs + 60_000,
                });
                bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(warmAsk), thread_id: null, created_at: null });
              }
              for (let p = 0; p < Math.ceil(warmupCount / cap); p += 1) {
                await responder.pollOnce();
              }

              // Sustained later-deadline (60s) arrivals every poll, with short-deadline (3s) urgent asks injected at polls 0, 4, 9
              const urgentPollArrival = new Map<string, number>();
              const urgentPollServed = new Map<string, number>();
              let seqLong = 0;

              for (let poll = 0; poll < 16; poll += 1) {
                nowMs += 200; // 16 * 200ms = 3.2s total; urgent 3s asks stay eligible for 15 polls
                for (let a = 0; a < arrivalPerPoll; a += 1) {
                  seqLong++;
                  const longAsk = buildAskEnvelope({
                    ...baseReq,
                    requestId: 'long-arr-' + String(seqLong).padStart(3, '0'),
                    expires: nowMs + 60_000,
                  });
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(longAsk), thread_id: null, created_at: null });
                }
                if (poll === 0 || poll === 4 || poll === 9) {
                  const uAsk = buildAskEnvelope({
                    ...baseReq,
                    requestId: urgentIdPrefix + poll,
                    expires: nowMs + 3_000,
                  });
                  urgentPollArrival.set(uAsk.requestId, poll);
                  bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(uAsk), thread_id: null, created_at: null });
                }

                const before = bus.sends.filter((s) => s.sender === coordinatorPeer).length;
                const stats = await responder.pollOnce();
                expect(stats.answered).toBeGreaterThanOrEqual(1);
                expect(stats.answered).toBeLessThanOrEqual(cap);
                const newlySent = bus.sends.filter((s) => s.sender === coordinatorPeer).slice(before);
                for (const s of newlySent) {
                  const env = parseWireEnvelope(s.args.text);
                  if (env && typeof env.requestId === 'string' && urgentPollArrival.has(env.requestId)) {
                    urgentPollServed.set(env.requestId, poll);
                  }
                }
              }

              // Every single urgent short-deadline ask MUST have been served on the EXACT poll it arrived (0-poll delay)!
              for (const [wireId, arrivalPoll] of urgentPollArrival.entries()) {
                expect({ cap, warmupCount, arrivalPerPoll, urgentIdPrefix, wireId, servedAt: urgentPollServed.get(wireId) }).toEqual({
                  cap,
                  warmupCount,
                  arrivalPerPoll,
                  urgentIdPrefix,
                  wireId,
                  servedAt: arrivalPoll,
                });
              }
            }
          }
        }
      }

      // B) Step-by-step parity with independent EDF-untried / LRU-attempted oracle mixing failures + scrolled-out replays + urgent arrivals + sustained 60s arrivals!
      {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const lanes = ['lane-1', 'lane-2', 'lane-3'] as const;
        const laneHist = new Map<string, RelayHistoryMessage[]>(lanes.map((l) => [l, []]));
        const failingWireIds = new Set<string>();
        const oracleAttemptSeq = new Map<string, number>();
        let oracleSeq = 0;

        const addAsk = (lane: string, reqId: string, ttlMs: number, failing = false) => {
          const ask = buildAskEnvelope({ ...baseReq, requestId: reqId, expires: nowMs + ttlMs });
          if (failing) failingWireIds.add(ask.requestId);
          const list = laneHist.get(lane)!;
          list.push({ id: 'm-' + reqId, from: hostPeer, lane, text: JSON.stringify(ask), thread_id: null, created_at: null });
          if (list.length > 100) list.shift();
          return ask;
        };

        // Seed 5 failing asks + 55 healthy asks on lane-2 + 50 healthy asks on lane-3 (110 asks -> replies on lane-1 will scroll out after 100!)
        for (let i = 0; i < 5; i += 1) addAsk('lane-2', 'fail-init-' + i, 20_000 + i * 100, true);
        for (let i = 0; i < 55; i += 1) addAsk('lane-2', 'ok-l2-' + String(i).padStart(3, '0'), 60_000 + i * 100);
        for (let i = 0; i < 50; i += 1) addAsk('lane-3', 'ok-l3-' + String(i).padStart(3, '0'), 70_000 + i * 100);

        const actualPicked: string[] = [];
        const responder = createAskContextResponder({
          transport: {
            async relayHistory(args) {
              return { messages: [...(laneHist.get(args.lane ?? 'lane-1') ?? [])].slice(-100) };
            },
            async relaySend({ text, lane }) {
              const parsed = JSON.parse(text);
              actualPicked.push(parsed.requestId);
              if (failingWireIds.has(parsed.requestId)) return { ok: false };
              const target = laneHist.get(lane ?? 'lane-1')!;
              target.push({ id: 'rep-' + actualPicked.length, from: coordinatorPeer, lane: lane ?? 'lane-1', text, thread_id: null, created_at: null });
              if (target.length > 100) target.shift();
              return { ok: true, id: 'rep-' + actualPicked.length };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          laneMode: { kind: 'explicit', lanes: [...lanes] },
          maxResponsesPerPoll: 1,
          now: () => nowMs,
        });

        const urgentExpected: string[] = [];
        for (let poll = 0; poll < 118; poll += 1) {
          if (poll === 10 || poll === 60 || poll === 105) {
            const u = addAsk('lane-3', 'urgent-burst-' + poll, 2_000);
            urgentExpected.push(u.requestId);
          }
          // Compute independent oracle's exact pick from visible history across lanes
          const allMsgs = lanes.flatMap((l) => laneHist.get(l)!.slice(-100));
          const answeredPairs = new Set<string>();
          const visibleLive = new Map<string, SchedItem>();
          for (const m of allMsgs) {
            const env = parseWireEnvelope(m.text);
            if (!env) continue;
            if (m.from === coordinatorPeer && env.kind === 'answer') {
              answeredPairs.add(env.requestId + '|' + env.askDigest);
            }
            if (m.from === hostPeer && env.kind === 'ask' && typeof env.requestId === 'string' && typeof env.expires === 'number' && typeof env.askDigest === 'string') {
              const reqCandidate = {
                job: env.job,
                worker: env.worker,
                requestId: env.requestId,
                revision: env.targetRevision,
                question: env.question,
                reason: env.reason,
                ...(env.inReplyTo === undefined ? {} : { inReplyTo: env.inReplyTo }),
                expires: env.expires,
              };
              if (validateLookupRequest(reqCandidate) && computeAskDigest(reqCandidate) === env.askDigest && reqCandidate.expires > nowMs) {
                visibleLive.set(env.requestId, {
                  wireId: env.requestId,
                  expires: reqCandidate.expires,
                  askDigest: env.askDigest,
                  attemptedSeq: oracleAttemptSeq.get(env.requestId) ?? 0,
                });
              }
            }
          }
          const pendingWork = [...visibleLive.values()].filter((w) => !answeredPairs.has(w.wireId + '|' + w.askDigest));
          const oraclePick = referenceOrder(pendingWork)[0];
          expect(oraclePick).toBeDefined();
          oracleAttemptSeq.set(oraclePick!.wireId, ++oracleSeq);

          const beforeLen = actualPicked.length;
          await responder.pollOnce();
          expect(actualPicked.length).toBe(beforeLen + 1);
          expect({ poll, picked: actualPicked[actualPicked.length - 1] }).toEqual({ poll, picked: oraclePick!.wireId });
        }
        // Every urgent ask injected during failing + scrolled-out traffic was picked immediately!
        for (const uId of urgentExpected) {
          expect(actualPicked.includes(uId)).toBe(true);
        }
      }
    });

    test('P8 #4 combined end-to-end lifecycle schedule: all three invariants exercised together across lookup and responder', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      let nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      const bus = createFakeRelayBus({ maxReturned: 100 });
      const responder = createAskContextResponder({
        transport: bus.transportFor(coordinatorPeer),
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        maxResponsesPerPoll: 1,
        now: () => nowMs,
      });

      // Phase 1: Conflicting asks on key-shared (10s TTL) -> responder answers conflict
      const cA = buildAskEnvelope({ ...baseReq, requestId: 'req-p8-e2e-shared', question: baseReq.question, expires: nowMs + 10_000 });
      const cB = buildAskEnvelope({ ...baseReq, requestId: 'req-p8-e2e-shared', question: 'Conflicting E2E question', expires: nowMs + 10_000 });
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(cA), thread_id: null, created_at: null });
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(cB), thread_id: null, created_at: null });
      expect((await responder.pollOnce()).conflicts).toBe(1);

      // Phase 2: Warmup with a 60s ask, then cross conflict expiry (+12s) and run 2 intervening polls while old conflict reply is STILL in history
      const warmAsk = buildAskEnvelope({ ...baseReq, requestId: 'req-p8-e2e-warm', expires: nowMs + 60_000 });
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(warmAsk), thread_id: null, created_at: null });
      expect((await responder.pollOnce()).answered).toBe(1);

      nowMs += 12_000;
      expect((await responder.pollOnce()).answered).toBe(0);
      expect((await responder.pollOnce()).answered).toBe(0);

      // Phase 3: 105 unrelated messages scroll old conflict reply out; then sustained 60s asks arrive alongside a 3s urgent fresh grant on req-p8-e2e-shared!
      for (let i = 0; i < 105; i += 1) {
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: 'e2e-scroll-' + i, thread_id: null, created_at: null });
      }
      const longBg = buildAskEnvelope({ ...baseReq, requestId: 'req-p8-e2e-long-bg', expires: nowMs + 60_000 });
      const urgentFresh = buildAskEnvelope({ ...baseReq, requestId: 'req-p8-e2e-shared', question: baseReq.question, expires: nowMs + 3_000 });
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(longBg), thread_id: null, created_at: null });
      bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(urgentFresh), thread_id: null, created_at: null });

      // Single cap=1 poll MUST pick urgentFresh FIRST (not longBg!) AND return answered (not resurrected conflict!)
      const pFresh = await responder.pollOnce();
      expect(pFresh.conflicts).toBe(0);
      expect(pFresh.answered).toBe(1);
      const reducedFresh = reduceAnswerMessages(
        bus.messages.slice(-100).map((m) => ({ id: m.id, from: m.from, text: m.text, thread_id: m.thread_id, created_at: m.created_at })),
        { ...urgentFresh, trustedPeer: coordinatorPeer, expectedAskDigest: urgentFresh.askDigest },
      );
      expect(reducedFresh).toEqual(expected);

      // Phase 4: Lookup side simultaneously handles withheld-during-reconciliation -> terminal unavailable (never pending!) alongside normal lookup -> answered
      let histStep = 0;
      const deferredWithheld = Promise.withResolvers<RelaySendResult>();
      const withheldReq: LookupRequest = { ...baseReq, requestId: 'req-p8-e2e-withheld', expires: nowMs + 60_000 };
      const withheldLookup = createAskContextLookup({
        transport: {
          async relayHistory() {
            histStep++;
            if (histStep === 2) {
              deferredWithheld.resolve({ ok: true, withheld: true });
              await new Promise((r) => setTimeout(r, 8));
            }
            return { messages: [] };
          },
          relaySend() {
            return deferredWithheld.promise;
          },
        },
        coordinatorPeer,
        selfPeer: hostPeer,
        callTimeoutMs: 15,
        waitBudgetMs: 120,
        initialPollMs: 10,
        maxPollMs: 20,
        maxPollsPerCall: 3,
        now: () => nowMs,
      });
      expect(await withheldLookup(withheldReq)).toEqual({ status: 'unavailable' });

      // Normal lookup for longBg reads responder's next poll answer cleanly
      const normalLookup = createAskContextLookup({
        transport: bus.transportFor(hostPeer),
        coordinatorPeer,
        selfPeer: hostPeer,
        waitBudgetMs: 200,
        initialPollMs: 10,
        maxPollMs: 20,
        maxPollsPerCall: 4,
        now: () => nowMs,
      });
      expect((await responder.pollOnce()).answered).toBe(1);
      expect(await normalLookup({ ...baseReq, requestId: 'req-p8-e2e-long-bg', expires: nowMs + 60_000 })).toEqual(expected);
    });

    test('P9 #1 reference model: live correlation identity never evicts at cap-1/cap/cap+1 across expiry and renewal', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      let nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;
      const CAP = 4096;

      // Seed 4,095 (cap-1) live asks in fast batches of 20 across a 100-msg ring buffer so key #0 and key #1 scroll out completely.
      // Key #2 gets a short TTL (60s) so we can verify expiry frees capacity for cap+1 without evicting keys #0/#1 (2h TTL).
      let visibleHistory: RelayHistoryMessage[] = [];
      const sentStatuses: Array<{ requestId: string; status: string }> = [];
      const responder = createAskContextResponder({
        transport: {
          async relayHistory() {
            return { messages: visibleHistory.slice(-100) };
          },
          async relaySend({ text }) {
            const env = parseWireEnvelope(text);
            if (env && typeof env.requestId === 'string' && typeof env.status === 'string') {
              sentStatuses.push({ requestId: env.requestId, status: env.status });
            }
            visibleHistory.push({ id: 'r-' + visibleHistory.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
            if (visibleHistory.length > 100) visibleHistory = visibleHistory.slice(-100);
            return { ok: true, id: 'ok-' + sentStatuses.length };
          },
        },
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        maxResponsesPerPoll: 20,
        now: () => nowMs,
      });

      const key0Req: LookupRequest = { ...baseReq, requestId: 'req-p9-cap-0000', expires: nowMs + 7_200_000 };
      const key1Req: LookupRequest = { ...baseReq, requestId: 'req-p9-cap-0001', expires: nowMs + 7_200_000 };
      const shortSlotReq: LookupRequest = { ...baseReq, requestId: 'req-p9-cap-0002', expires: nowMs + 60_000 };

      const pushAndPollBatch = async (reqs: LookupRequest[]) => {
        for (const r of reqs) {
          visibleHistory.push({ id: 'a-' + r.requestId, from: hostPeer, text: JSON.stringify(buildAskEnvelope(r)), thread_id: null, created_at: null });
        }
        if (visibleHistory.length > 100) visibleHistory = visibleHistory.slice(-100);
        return responder.pollOnce();
      };

      // Fill cap - 1 = 4,095 live keys (exact fixture 2h TTL except shortSlotReq at 60s)
      const initialReqs: LookupRequest[] = [key0Req, key1Req, shortSlotReq];
      for (let i = 3; i < CAP - 1; i += 1) {
        initialReqs.push({ ...baseReq, requestId: 'req-p9-cap-' + String(i).padStart(4, '0'), expires: nowMs + 7_200_000 });
      }
      for (let i = 0; i < initialReqs.length; i += 20) {
        const stats = await pushAndPollBatch(initialReqs.slice(i, i + 20));
        expect(stats.answered).toBe(Math.min(20, initialReqs.length - i));
      }

      // cap (4,096th live key) MUST be admitted and answered cleanly
      const capReq: LookupRequest = { ...baseReq, requestId: 'req-p9-cap-4095', expires: nowMs + 7_200_000 };
      const pCap = await pushAndPollBatch([capReq]);
      expect(pCap.answered).toBe(1);

      // cap + 1 (4,097th unseen live key while all 4,096 are unexpired) MUST backpressure (0 answered, NEVER evicting key #0!)
      const overCapReq: LookupRequest = { ...baseReq, requestId: 'req-p9-cap-4096-over', expires: nowMs + 7_200_000 };
      const beforeOver = sentStatuses.length;
      const pOver = await pushAndPollBatch([overCapReq]);
      expect(pOver.answered).toBe(0);
      expect(sentStatuses.length).toBe(beforeOver);

      // Exact Astra P9 #1 repro: reusing key #0 (scrolled out 4,095 keys ago, still unexpired) with changed question MUST return conflict!
      const changedKey0 = buildAskEnvelope({ ...key0Req, question: 'Changed question reusing live ID after 4096 requests' });
      const beforeConflict = sentStatuses.length;
      visibleHistory.push({ id: 'a-key0-conflict', from: hostPeer, text: JSON.stringify(changedKey0), thread_id: null, created_at: null });
      if (visibleHistory.length > 100) visibleHistory = visibleHistory.slice(-100);
      const pConflict = await responder.pollOnce();
      expect(pConflict.conflicts).toBe(1);
      expect(pConflict.answered).toBe(1);
      expect(sentStatuses.slice(beforeConflict)).toEqual([{ requestId: changedKey0.requestId, status: 'conflict' }]);

      // Renewal on live scrolled-out key #1 (same digest, extended TTL) while still at cap=4096 MUST succeed cleanly!
      const renewedKey1 = buildAskEnvelope({ ...key1Req, expires: nowMs + 10_000_000 });
      const beforeRenew = sentStatuses.length;
      visibleHistory.push({ id: 'a-key1-renew', from: hostPeer, text: JSON.stringify(renewedKey1), thread_id: null, created_at: null });
      if (visibleHistory.length > 100) visibleHistory = visibleHistory.slice(-100);
      const pRenew = await responder.pollOnce();
      expect(pRenew.conflicts).toBe(0);
      expect(pRenew.answered).toBe(1);
      expect(sentStatuses.slice(beforeRenew)).toEqual([{ requestId: renewedKey1.requestId, status: 'answered' }]);

      // Advance clock past shortSlotReq expiry (+65s): 1 slot frees cleanly -> previously backpressured overCapReq (cap+1) is NOW admitted and answered!
      nowMs += 65_000;
      const beforeAdmit = sentStatuses.length;
      const pAfterExpiry = await responder.pollOnce();
      expect(pAfterExpiry.answered).toBe(1);
      expect(pAfterExpiry.conflicts).toBe(0);
      expect(sentStatuses.slice(beforeAdmit)).toEqual([{ requestId: buildAskEnvelope(overCapReq).requestId, status: 'answered' }]);
      expect(reduceAnswerMessages(visibleHistory, { ...buildAskEnvelope(overCapReq), trustedPeer: coordinatorPeer, expectedAskDigest: buildAskEnvelope(overCapReq).askDigest })).toEqual(expected);
    });

    test('P9 #2/#3 reference model: stalled history interrupted by terminal send outcomes on lookup, and responder retains late withheld/masked outcomes without cross-epoch leakage', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      // A) Lookup P9 #2 exact repro: send times out at callTimeoutMs, reconciliation history HANGS, send resolves credentials_masked/withheld -> interrupts before waitBudgetMs -> unavailable, retry does NOT resend!
      for (const terminalPayload of [{ ok: true, credentials_masked: true }, { ok: true, withheld: true }] as const) {
        const nowMs = CONTRACT_FIXTURE.nowMs;
        const req: LookupRequest = { ...baseReq, requestId: 'req-p9-2-stalled-rec-' + (terminalPayload.withheld ? 'w' : 'm'), expires: nowMs + 60_000 };
        let histCalls = 0;
        let sendCalls = 0;
        let reconcileAborted = false;
        const deferredSend = Promise.withResolvers<RelaySendResult>();

        const lookup = createAskContextLookup({
          transport: {
            relayHistory(_args, callOpts) {
              histCalls++;
              if (histCalls === 1) return Promise.resolve({ messages: [] });
              if (histCalls === 2) {
                // Reconciliation history hangs while send settles 9ms later!
                setTimeout(() => deferredSend.resolve(terminalPayload), 9);
                return new Promise((_res, rej) => {
                  callOpts?.signal?.addEventListener('abort', () => {
                    reconcileAborted = true;
                    rej(new Error('reconcile-aborted'));
                  }, { once: true });
                });
              }
              return Promise.resolve({ messages: [] });
            },
            relaySend() {
              sendCalls++;
              return deferredSend.promise;
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          callTimeoutMs: 120,
          waitBudgetMs: 180,
          initialPollMs: 15,
          maxPollMs: 30,
          maxPollsPerCall: 4,
          now: () => nowMs,
        });

        const t0 = Date.now();
        const r1 = await lookup(req);
        const elapsed = Date.now() - t0;
        expect(r1).toEqual({ status: 'unavailable' });
        expect(reconcileAborted).toBe(true);
        expect(elapsed).toBeLessThan(175); // interrupted well before 180ms waitBudgetMs (reconcile callTimeoutMs=120 > remaining 60ms)!
        expect(sendCalls).toBe(1);

        // Retry of the same live request MUST return unavailable without resending!
        const r2 = await lookup(req);
        expect(r2).toEqual({ status: 'unavailable' });
        expect(sendCalls).toBe(1);
      }

      // B) Lookup P9 #2 stalled poll history + timed-out caller delayed terminal outcome + post-expiry recovery + cancellation
      {
        let nowMs = CONTRACT_FIXTURE.nowMs;
        const req: LookupRequest = { ...baseReq, requestId: 'req-p9-2-delayed-after-timeout', expires: nowMs + 10_000 };
        const deferred = Promise.withResolvers<RelaySendResult>();
        let sendCalls = 0;
        const history: RelayHistoryMessage[] = [];
        const lookup = createAskContextLookup({
          transport: {
            async relayHistory() {
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              sendCalls++;
              if (sendCalls === 1) return await deferred.promise;
              const ask = JSON.parse(text);
              history.push({ id: 'ans-post-exp', from: coordinatorPeer, text: JSON.stringify(buildAnswerEnvelope(ask, expected)), thread_id: null, created_at: null });
              return { ok: true, id: 'ok-post-exp' };
            },
          },
          coordinatorPeer,
          selfPeer: hostPeer,
          callTimeoutMs: 150,
          waitBudgetMs: 30,
          initialPollMs: 10,
          maxPollMs: 15,
          maxPollsPerCall: 3,
          now: () => nowMs,
        });

        // Caller 1 times out to pending while send #1 is still in flight
        expect(await lookup(req)).toEqual({ status: 'pending' });
        expect(sendCalls).toBe(1);

        // Send #1 settles credentials_masked AFTER Caller 1 already timed out
        deferred.resolve({ ok: true, credentials_masked: true });
        await new Promise((r) => setTimeout(r, 10));

        // Caller 2 retrying the same live grant gets unavailable with ZERO duplicate sends!
        expect(await lookup(req)).toEqual({ status: 'unavailable' });
        expect(sendCalls).toBe(1);

        // Caller 3 cancelled mid-flight still respects cancellation -> pending
        const ac = new AbortController();
        ac.abort(new Error('pre-cancel'));
        expect(await lookup(req, { signal: ac.signal })).toEqual({ status: 'pending' });

        // Once the withheld grant expires (+15s), a fresh grant sends cleanly and succeeds!
        nowMs += 15_000;
        const freshReq: LookupRequest = { ...req, expires: nowMs + 60_000 };
        expect(await lookup(freshReq)).toEqual(expected);
        expect(sendCalls).toBe(2);
      }

      // C) Responder P9 #3 exact repro: excerpt send times out, resolves late with withheld/masked/partial BEFORE poll 2 -> poll 2 sends compact unavailable ONLY!
      for (const latePayload of [
        { ok: true, withheld: true },
        { ok: true, credentials_masked: true },
        { ok: true, delivered_whole: false },
      ] as const) {
        let nowMs = CONTRACT_FIXTURE.nowMs;
        const reqId = 'req-p9-3-late-' + (latePayload.withheld ? 'w' : latePayload.credentials_masked ? 'm' : 'p');
        const ask = buildAskEnvelope({ ...baseReq, requestId: reqId, expires: nowMs + 10_000 });
        const history: RelayHistoryMessage[] = [
          { id: 'a1', from: hostPeer, text: JSON.stringify(ask), thread_id: null, created_at: null },
        ];
        const sentStatuses: string[] = [];
        const lateDeferred = Promise.withResolvers<RelaySendResult>();

        const responder = createAskContextResponder({
          transport: {
            async relayHistory() {
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              const parsed = JSON.parse(text);
              sentStatuses.push(parsed.status);
              if (sentStatuses.length === 1) return await lateDeferred.promise;
              history.push({ id: 'r-' + sentStatuses.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
              return { ok: true, id: 'ok-' + sentStatuses.length };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          callTimeoutMs: 20,
          now: () => nowMs,
        });

        // Poll 1: excerpt send times out at callTimeoutMs (20ms)
        const p1 = await responder.pollOnce();
        expect(p1.errors).toBe(1);
        expect(sentStatuses).toEqual(['answered']);

        // Late terminal rejection resolves BEFORE poll 2 starts!
        lateDeferred.resolve(latePayload);
        await new Promise((r) => setTimeout(r, 10));

        // Poll 2 MUST send compact unavailable (NOT retry 'answered'!)
        const p2 = await responder.pollOnce();
        expect(p2.answered).toBe(1);
        expect(sentStatuses).toEqual(['answered', 'unavailable']);
      }

      // D) Responder P9 #3 guard: late withheld outcome resolving AFTER grant expiry + fresh epoch MUST NOT poison the fresh epoch!
      {
        let nowMs = CONTRACT_FIXTURE.nowMs;
        const reqId = 'req-p9-3-late-after-expiry';
        const ask1 = buildAskEnvelope({ ...baseReq, requestId: reqId, expires: nowMs + 5_000 });
        let history: RelayHistoryMessage[] = [
          { id: 'a1', from: hostPeer, text: JSON.stringify(ask1), thread_id: null, created_at: null },
        ];
        const sentStatuses: string[] = [];
        const lateAfterExpiry = Promise.withResolvers<RelaySendResult>();

        const responder = createAskContextResponder({
          transport: {
            async relayHistory() {
              return { messages: [...history] };
            },
            async relaySend({ text }) {
              const parsed = JSON.parse(text);
              sentStatuses.push(parsed.status);
              if (sentStatuses.length === 1) return await lateAfterExpiry.promise;
              history.push({ id: 'r-' + sentStatuses.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
              return { ok: true, id: 'ok-' + sentStatuses.length };
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          callTimeoutMs: 20,
          now: () => nowMs,
        });

        expect((await responder.pollOnce()).errors).toBe(1);
        // Advance past ask1 expiry, clear history, and let late withheld outcome arrive AFTER expiry!
        nowMs += 10_000;
        history = [];
        lateAfterExpiry.resolve({ ok: true, withheld: true });
        await new Promise((r) => setTimeout(r, 10));

        const freshAsk = buildAskEnvelope({ ...baseReq, requestId: reqId, expires: nowMs + 60_000 });
        history.push({ id: 'a2', from: hostPeer, text: JSON.stringify(freshAsk), thread_id: null, created_at: null });
        const pFresh = await responder.pollOnce();
        expect(pFresh.answered).toBe(1);
        expect(sentStatuses).toEqual(['answered', 'answered']);
      }
    });

    test('P9 #4 reference scheduler: failed short-deadline retries receive bounded service under sustained arrivals without starving untried peers', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;

      // A) Exact Astra P9 #4 repro + generalized matrix (TTL={500ms, 3000ms, 4000ms} x arrivalTTL={5000ms, 60000ms} x transientFails={1, 2})
      for (const shortTtl of [500, 3_000, 4_000] as const) {
        for (const arrivalTtl of [5_000, 60_000] as const) {
          for (const transientFails of [1, 2] as const) {
            if (shortTtl === 500 && transientFails === 2) continue; // 500ms budget with 100ms step only has 4 steps
            let nowMs = CONTRACT_FIXTURE.nowMs;
            const stepMs = shortTtl === 500 ? 100 : 200;
            const bus = createFakeRelayBus({ maxReturned: 100 });
            const urgentAsk = buildAskEnvelope({
              ...baseReq,
              requestId: 'req-p9-4-urg-' + shortTtl + '-' + arrivalTtl + '-' + transientFails,
              expires: nowMs + shortTtl,
            });
            bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(urgentAsk), thread_id: null, created_at: null });

            let remainingFails: number = transientFails;
            let urgentAnsweredAt = -1;
            let untriedServed = 0;
            const rawTransport = bus.transportFor(coordinatorPeer);

            const responder = createAskContextResponder({
              transport: {
                relayHistory: (args, opts) => rawTransport.relayHistory(args, opts),
                async relaySend(args, opts) {
                  const parsed = JSON.parse(args.text);
                  if (parsed.requestId === urgentAsk.requestId && remainingFails > 0) {
                    remainingFails--;
                    return { ok: false };
                  }
                  const res = await rawTransport.relaySend(args, opts);
                  if (parsed.requestId === urgentAsk.requestId) urgentAnsweredAt = nowMs - CONTRACT_FIXTURE.nowMs;
                  else untriedServed++;
                  return res;
                },
              },
              hostPeer,
              selfPeer: coordinatorPeer,
              approvedIndex: CONTRACT_FIXTURE.approvedIndex,
              maxResponsesPerPoll: 1,
              now: () => nowMs,
            });

            // Poll 0 at t=0: urgentAsk hits transient ok:false
            const p0 = await responder.pollOnce();
            expect(p0.errors).toBe(1);

            const totalPolls = Math.floor(shortTtl / stepMs);
            for (let p = 1; p <= totalPolls; p += 1) {
              nowMs += stepMs;
              const arrAsk = buildAskEnvelope({
                ...baseReq,
                requestId: 'req-p9-4-arr-' + p,
                expires: nowMs + arrivalTtl,
              });
              bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(arrAsk), thread_id: null, created_at: null });
              await responder.pollOnce();
            }

            expect({ shortTtl, arrivalTtl, transientFails, urgentAnsweredAt }).toEqual({
              shortTtl,
              arrivalTtl,
              transientFails,
              urgentAnsweredAt: expect.any(Number),
            });
            expect(urgentAnsweredAt).toBeGreaterThan(0);
            expect(urgentAnsweredAt).toBeLessThan(shortTtl);
            expect(untriedServed).toBeGreaterThanOrEqual(1);
          }
        }
      }

      // B) Anti-starvation proof: persistently failing 3s poison ask under sustained 60s arrivals NEVER starves untried arrivals (>=50% slots go to untried!)
      {
        let nowMs = CONTRACT_FIXTURE.nowMs;
        const bus = createFakeRelayBus({ maxReturned: 100 });
        const poisonAsk = buildAskEnvelope({ ...baseReq, requestId: 'req-p9-4-poison', expires: nowMs + 3_000 });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(poisonAsk), thread_id: null, created_at: null });
        const rawTransport = bus.transportFor(coordinatorPeer);
        let untriedServed = 0;
        let poisonTries = 0;

        const responder = createAskContextResponder({
          transport: {
            relayHistory: (args, opts) => rawTransport.relayHistory(args, opts),
            async relaySend(args, opts) {
              const parsed = JSON.parse(args.text);
              if (parsed.requestId === poisonAsk.requestId) {
                poisonTries++;
                return { ok: false };
              }
              untriedServed++;
              return rawTransport.relaySend(args, opts);
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          maxResponsesPerPoll: 1,
          now: () => nowMs,
        });

        await responder.pollOnce(); // Poll 0: poison fails once
        for (let p = 1; p <= 14; p += 1) {
          nowMs += 200;
          const arrAsk = buildAskEnvelope({ ...baseReq, requestId: 'req-p9-4-bg-' + p, expires: nowMs + 60_000 });
          bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(arrAsk), thread_id: null, created_at: null });
          await responder.pollOnce();
        }
        // At least 7 of 14 post-failure polls served untried peers (never starved!), while poison still got bounded retries (>1)!
        expect(untriedServed).toBeGreaterThanOrEqual(7);
        expect(poisonTries).toBeGreaterThanOrEqual(2);
        expect(poisonTries).toBeLessThanOrEqual(7);
      }

      // C) Head-of-line & outage recovery: earlier-failed +60s retry must NOT head-of-line block later-failed +3s retry under sustained +60s arrivals
      {
        let nowMs = CONTRACT_FIXTURE.nowMs;
        const bus = createFakeRelayBus({ maxReturned: 100 });
        const longFail = buildAskEnvelope({ ...baseReq, requestId: 'req-p9-4-long-fail', expires: nowMs + 60_000 });
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(longFail), thread_id: null, created_at: null });
        const rawTransport = bus.transportFor(coordinatorPeer);
        let failedLong = false;
        let failedShort = false;
        let shortAnsweredAt: number | null = null;
        let shortAskId = '';

        const responder = createAskContextResponder({
          transport: {
            relayHistory: (args, opts) => rawTransport.relayHistory(args, opts),
            async relaySend(args, opts) {
              const parsed = JSON.parse(args.text);
              if (parsed.requestId === longFail.requestId && !failedLong) {
                failedLong = true;
                return { ok: false };
              }
              if (parsed.requestId === shortAskId) {
                if (!failedShort) {
                  failedShort = true;
                  return { ok: false };
                }
                shortAnsweredAt = nowMs - CONTRACT_FIXTURE.nowMs;
              }
              return rawTransport.relaySend(args, opts);
            },
          },
          hostPeer,
          selfPeer: coordinatorPeer,
          approvedIndex: CONTRACT_FIXTURE.approvedIndex,
          maxResponsesPerPoll: 1,
          now: () => nowMs,
        });

        await responder.pollOnce(); // longFail fails first (lower seq!)
        nowMs += 50;
        const shortFail = buildAskEnvelope({ ...baseReq, requestId: 'req-p9-4-short-fail', expires: nowMs + 3_000 });
        shortAskId = shortFail.requestId;
        bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(shortFail), thread_id: null, created_at: null });
        await responder.pollOnce(); // shortFail fails second (higher seq, much earlier deadline!)
        expect(failedLong).toBe(true);
        expect(failedShort).toBe(true);

        for (let p = 1; p <= 8 && shortAnsweredAt === null; p += 1) {
          nowMs += 200;
          const arrAsk = buildAskEnvelope({ ...baseReq, requestId: 'req-p9-4-hol-' + p, expires: nowMs + 60_000 });
          bus.pushRaw({ from: hostPeer, to: coordinatorPeer, text: JSON.stringify(arrAsk), thread_id: null, created_at: null });
          await responder.pollOnce();
        }
        expect(shortAnsweredAt).not.toBeNull();
        expect(shortAnsweredAt!).toBeLessThan(3_000);
      }
    });

    test('P9 #5 combined saturation schedule: identity cap + late withheld outcomes + timed-out stalled lookup + urgent retry under sustained arrivals hold simultaneously', async () => {
      const { hostPeer, coordinatorPeer } = CONTRACT_FIXTURE.peers;
      let nowMs = CONTRACT_FIXTURE.nowMs;
      const baseReq = CONTRACT_FIXTURE.vectors.turn1Answered.request;
      const expected = CONTRACT_FIXTURE.vectors.turn1Answered.expectedLookupResult;

      // 1) Responder near saturation (4,093 live filler keys + 1 short-lived filler + 1 late-withheld key + 1 urgent transient-fail key = 4,096 live keys!)
      let history: RelayHistoryMessage[] = [];
      const respStatuses = new Map<string, string[]>();
      const lateRespDeferred = Promise.withResolvers<RelaySendResult>();
      let urgentFailsLeft = 1;

      const responder = createAskContextResponder({
        transport: {
          async relayHistory() {
            return { messages: history.slice(-100) };
          },
          async relaySend({ text }) {
            const parsed = JSON.parse(text);
            const list = respStatuses.get(parsed.requestId) ?? [];
            list.push(parsed.status);
            respStatuses.set(parsed.requestId, list);
            if (parsed.requestId === lateWithheldAsk.requestId && list.length === 1) {
              return await lateRespDeferred.promise;
            }
            if (parsed.requestId === urgentRetryAsk.requestId && urgentFailsLeft > 0) {
              urgentFailsLeft--;
              return { ok: false };
            }
            history.push({ id: 'r-' + history.length, from: coordinatorPeer, text, thread_id: null, created_at: null });
            if (history.length > 100) history = history.slice(-100);
            return { ok: true, id: 'ok-' + history.length };
          },
        },
        hostPeer,
        selfPeer: coordinatorPeer,
        approvedIndex: CONTRACT_FIXTURE.approvedIndex,
        callTimeoutMs: 20,
        maxResponsesPerPoll: 1,
        now: () => nowMs,
      });

      const key0Req: LookupRequest = { ...baseReq, requestId: 'req-p9-comb-0000', expires: nowMs + 7_200_000 };
      const lateWithheldReq: LookupRequest = { ...baseReq, requestId: 'req-p9-comb-late-wh', expires: nowMs + 60_000 };
      const urgentRetryReq: LookupRequest = { ...baseReq, requestId: 'req-p9-comb-urgent', expires: nowMs + 3_000 };
      const lateWithheldAsk = buildAskEnvelope(lateWithheldReq);
      const urgentRetryAsk = buildAskEnvelope(urgentRetryReq);

      // Seed 4,094 live keys rapidly via batches on a 20-cap warmup? No, use same responder instance with cap=1 for 10? Wait: fill 4,094 keys with a helper responder? No — use maxResponsesPerPoll=20 for fill? Better: test cap=1 scheduling AND cap=4096 identity on the SAME responder by seeding 4,094 live keys in 205 polls with maxResponsesPerPoll=20?
      // Wait: to exercise BOTH cap=1 urgent retry AND saturation simultaneously, push 4,094 keys at cap=1? 4094 polls takes ~50ms in memory! Let's check: or fill 4,094 keys across 4,094 fast polls? Even faster: observeRequest tracks ALL visible asks in groups during ONE poll regardless of maxResponsesPerPoll!
      // Push 100 asks per poll x 41 polls = 4,094 tracked live keys in ~20ms while keeping maxResponsesPerPoll=1!
      history.push({ id: 'k0', from: hostPeer, text: JSON.stringify(buildAskEnvelope(key0Req)), thread_id: null, created_at: null });
      await responder.pollOnce(); // serves key0 (tracked #1)
      let trackedIdx = 1;
      for (let batch = 0; batch < 41 && trackedIdx < 4094; batch += 1) {
        history = [];
        const batchSize = Math.min(100, 4094 - trackedIdx);
        for (let j = 0; j < batchSize; j += 1) {
          const ttl = trackedIdx === 1 ? 500 : 7_200_000; // slot #1 expires at +500ms!
          const r: LookupRequest = { ...baseReq, requestId: 'req-p9-comb-f-' + trackedIdx, expires: nowMs + ttl };
          history.push({ id: 'f-' + trackedIdx, from: hostPeer, text: JSON.stringify(buildAskEnvelope(r)), thread_id: null, created_at: null });
          trackedIdx++;
        }
        await responder.pollOnce();
      }
      // Now responder holds 4,094 live tracked keys (key0 + 4,093 fillers, incl. slot #1 expiring at +500ms)

      // Slot #4,095 = urgentRetryAsk (+3s), Slot #4,096 = lateWithheldAsk (+60s) -> reaches exact cap 4,096!
      history = [
        { id: 'u-ask', from: hostPeer, text: JSON.stringify(urgentRetryAsk), thread_id: null, created_at: null },
        { id: 'lw-ask', from: hostPeer, text: JSON.stringify(lateWithheldAsk), thread_id: null, created_at: null },
      ];
      // Poll A (t=0): urgentRetryAsk fails transiently (ok:false)
      expect((await responder.pollOnce()).errors).toBe(1);
      // Poll B (t=+100ms): lateWithheldAsk excerpt send times out at 20ms
      nowMs += 100;
      expect((await responder.pollOnce()).errors).toBe(1);
      // Late withheld ACK resolves before next poll!
      lateRespDeferred.resolve({ ok: true, withheld: true });
      await new Promise((r) => setTimeout(r, 10));

      // Unseen key #4,097 arrives while all 4,096 live slots are full -> backpressured!
      const unseenOver = buildAskEnvelope({ ...baseReq, requestId: 'req-p9-comb-over-4097', expires: nowMs + 60_000 });
      history.push({ id: 'over-4097', from: hostPeer, text: JSON.stringify(unseenOver), thread_id: null, created_at: null });

      // Poll C (t=+400ms): urgentRetryAsk (3s, backoff elapsed!) retries and SUCCEEDS even while saturated and with unseenOver present!
      nowMs += 300;
      expect((await responder.pollOnce()).answered).toBe(1);
      expect(respStatuses.get(urgentRetryAsk.requestId)).toEqual(['answered', 'answered']);

      // Poll D (t=+450ms): lateWithheldAsk sends compact unavailable ONLY (never retries 'answered'!), unseenOver still backpressured!
      nowMs += 50;
      expect((await responder.pollOnce()).answered).toBe(1);
      expect(respStatuses.get(lateWithheldAsk.requestId)).toEqual(['answered', 'unavailable']);
      expect(respStatuses.get(unseenOver.requestId)).toBeUndefined();

      // Identity guarantee while saturated: key0 (from batch 0!) with mutated question MUST return conflict!
      const key0Mutated = buildAskEnvelope({ ...key0Req, question: 'Mutated key0 under combined saturation' });
      history.push({ id: 'k0-mut', from: hostPeer, text: JSON.stringify(key0Mutated), thread_id: null, created_at: null });
      const pMut = await responder.pollOnce();
      expect(pMut.conflicts).toBe(1);
      expect(respStatuses.get(key0Mutated.requestId)).toEqual(['answered', 'conflict']);

      // Expiry frees slot #1 (+500ms -> now at +600ms) -> unseenOver (4,097th key) is now admitted and answered cleanly!
      nowMs += 150;
      const pAdmit = await responder.pollOnce();
      expect(pAdmit.answered).toBe(1);
      expect(respStatuses.get(unseenOver.requestId)).toEqual(['answered']);

      // 2) Simultaneously verify lookup stalled-reconciliation interruption + zero duplicate sends on retry
      const lookupDeferred = Promise.withResolvers<RelaySendResult>();
      let lSendCalls = 0;
      let lHistCalls = 0;
      const lookup = createAskContextLookup({
        transport: {
          relayHistory(_args, callOpts) {
            lHistCalls++;
            if (lHistCalls === 2) {
              setTimeout(() => lookupDeferred.resolve({ ok: true, credentials_masked: true }), 8);
              return new Promise((_res, rej) => {
                callOpts?.signal?.addEventListener('abort', () => rej(new Error('interrupted')), { once: true });
              });
            }
            return Promise.resolve({ messages: [] });
          },
          relaySend() {
            lSendCalls++;
            return lookupDeferred.promise;
          },
        },
        coordinatorPeer,
        selfPeer: hostPeer,
        callTimeoutMs: 20,
        waitBudgetMs: 300,
        now: () => nowMs,
      });
      const combLookupReq: LookupRequest = { ...baseReq, requestId: 'req-p9-comb-lookup-masked', expires: nowMs + 60_000 };
      expect(await lookup(combLookupReq)).toEqual({ status: 'unavailable' });
      expect(await lookup(combLookupReq)).toEqual({ status: 'unavailable' });
      expect(lSendCalls).toBe(1);
    });
  });
});
