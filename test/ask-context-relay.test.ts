import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

        writeFileSync(join(isoDir, 'probe.mjs'), probeScript, 'utf8');
        const nodeRun = spawnSync('node', ['probe.mjs'], {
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
          'node',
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

  describe('6. 100 simultaneous synthetic workers interleaved isolation property check (not a live throughput claim)', () => {
    test('100 interleaved workers x 2 dependent turns across shared and isolated jobs with duplicates, disconnects, cancels, expiries & spoofing have zero crossed answers', async () => {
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
    });
  });
});
