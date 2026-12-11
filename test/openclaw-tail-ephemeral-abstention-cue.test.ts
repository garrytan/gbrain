/**
 * GST-6154: 1-line entity/scope verification + explicit abstention cue in
 * tail_ephemeral proactive context and turn-context assembly, while keeping
 * frozen prompt-cache prefixes and historical messages (#11374 / GST-6158)
 * 100% byte-identical across turns.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';
import { assembleTurn } from '../src/core/context/assemble-turn.ts';

import { injectDynamicTailIntoModelRequest, TURN_TAIL_OPEN_TAG } from '../src/core/context/model-request-tail.ts';
import {
  assembleTurnContext,
  PROACTIVE_CANONICAL_COMPLETENESS_CUE,
  PROACTIVE_CONTEXT_VERIFICATION_CUE,
  TURN_CONTEXT_ENVELOPE,
} from '../src/core/context/turn-context.ts';
import {
  PROACTIVE_CANONICAL_COMPLETENESS_CUE as LEAF_COMPLETENESS_CUE,
  PROACTIVE_CONTEXT_VERIFICATION_CUE as LEAF_CUE,
} from '../src/core/context/turn-context-envelope.ts';
import {
  PROACTIVE_CANONICAL_COMPLETENESS_CUE as REFLEX_COMPLETENESS_CUE,
  renderPointerBlock,
} from '../src/core/context/retrieval-reflex.ts';
import { renderReflexAddition } from '../src/core/context/reflex.ts';
import { TurnMemory, TurnTailCoordinator } from '../src/core/context/turn-tail.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { withEnv } from './helpers/with-env.ts';

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-gst6154-'));
  mkdirSync(join(dir, 'memory'), { recursive: true });
  mkdirSync(join(dir, 'ops'), { recursive: true });
  writeFileSync(
    join(dir, 'memory', 'heartbeat-state.json'),
    JSON.stringify({ homeLocation: { city: 'Austin', timezone: 'America/Chicago' } }),
  );
  writeFileSync(join(dir, 'memory', 'upcoming-flights.json'), '{}');
  writeFileSync(join(dir, 'ops', 'tasks.md'), '## Today\n- [ ] Review project notes\n');
  return dir;
}

describe('GST-6154: PROACTIVE_CONTEXT_VERIFICATION_CUE contract', () => {
  test('is a single concise line shared between the zero-import envelope leaf and turn-context', () => {
    expect(PROACTIVE_CONTEXT_VERIFICATION_CUE).toBe(LEAF_CUE);
    expect(PROACTIVE_CONTEXT_VERIFICATION_CUE.length).toBeGreaterThan(60);
    expect(PROACTIVE_CONTEXT_VERIFICATION_CUE.length).toBeLessThanOrEqual(280);
    expect(PROACTIVE_CONTEXT_VERIFICATION_CUE).not.toContain('\n');
    expect(PROACTIVE_CONTEXT_VERIFICATION_CUE.toLowerCase()).toContain('verify');
    expect(PROACTIVE_CONTEXT_VERIFICATION_CUE.toLowerCase()).toContain('abstain');
    expect(PROACTIVE_CONTEXT_VERIFICATION_CUE.toLowerCase()).toContain('get_page');
  });

  test('PROACTIVE_CANONICAL_COMPLETENESS_CUE is concise, honest, shared across leaf/reflex/turn-context, and never duplicated (GST-6257)', () => {
    expect(PROACTIVE_CANONICAL_COMPLETENESS_CUE).toBe(LEAF_COMPLETENESS_CUE);
    expect(PROACTIVE_CANONICAL_COMPLETENESS_CUE).toBe(REFLEX_COMPLETENESS_CUE);
    expect(PROACTIVE_CANONICAL_COMPLETENESS_CUE.length).toBeGreaterThan(60);
    expect(PROACTIVE_CANONICAL_COMPLETENESS_CUE.length).toBeLessThanOrEqual(200);
    expect(PROACTIVE_CANONICAL_COMPLETENESS_CUE).not.toContain('\n');
    expect(PROACTIVE_CANONICAL_COMPLETENESS_CUE.toLowerCase()).toContain('canonical registry');
    expect(PROACTIVE_CANONICAL_COMPLETENESS_CUE.toLowerCase()).toContain('partial');
    expect(PROACTIVE_CANONICAL_COMPLETENESS_CUE.toLowerCase()).toContain('truncated');

    const pointer = {
      display: 'Registry Index',
      slug: 'reference/registry-index',
      source_id: 'default',
      synopsis: 'Complete active set.',
      arm: 'title' as const,
      confidence: 0.9,
    };
    const block = renderPointerBlock([pointer]);
    expect(block).toContain(PROACTIVE_CANONICAL_COMPLETENESS_CUE);
    expect(block.split(PROACTIVE_CANONICAL_COMPLETENESS_CUE)).toHaveLength(2);

    const combined = renderReflexAddition(block, [{
      display: 'Volunteered Index',
      slug: 'reference/volunteered-index',
      source_id: 'default',
      synopsis: 'Secondary index.',
      arm: 'title',
      confidence: 0.85,
      rationale: 'exact title',
    }]);
    expect(combined).toBeTruthy();
    expect(combined!.split(PROACTIVE_CANONICAL_COMPLETENESS_CUE)).toHaveLength(2);
  });
});

describe('GST-6154: OpenClaw tail_ephemeral delivery + #11374 prefix stability', () => {
  test('emits the 1-line cue inside tail_ephemeral dynamicTail while keeping frozen prefix & history byte-identical', async () => {
    const dir = makeWorkspace();
    const foldStoreDir = join(dir, 'folds');
    try {
      await withEnv({ GBRAIN_BACKUP_CHECK: 'off' }, async () => {
        const coordinator = new TurnTailCoordinator({ initialMode: 'model_request' });
        const engine = createGBrainContextEngine({
          workspaceDir: dir,
          promptCacheMode: 'tail_ephemeral',
          tailCoordinator: coordinator,
          contextFolding: { enabled: true, storeDir: foldStoreDir },
          resolveEntities: async () => ({
            pointers: [{
              name: 'Project Alpha',
              display: 'Project Alpha',
              slug: 'projects/project-alpha',
              source_id: 'default',
              synopsis: 'Primary roadmap for Q3.',
              arm: 'title',
              confidence: 0.9,
              rationale: 'exact title',
            }],
            text: [
              '## Brain pages mentioned this turn',
              '- **Project Alpha** → `projects/project-alpha` — Primary roadmap for Q3.',
            ].join('\n'),
          }),
        });

        const largeToolOutput = 'x'.repeat(2400);
        const turn1Messages = [
          { role: 'user', content: 'Check Project Alpha status' },
          { role: 'assistant', content: 'Checking tool output' },
          { role: 'tool', tool_call_id: 'call_1', name: 'search', content: largeToolOutput },
          { role: 'user', content: 'What is the Project Alpha Beta deadline?' },
        ];
        const turn1Snap = JSON.stringify(turn1Messages);

        const res1 = await engine.assemble({
          sessionId: 'sess-6154',
          turnId: 'turn-1',
          messages: turn1Messages,
          tokenBudget: 800,
        });

        // Frozen prefix must NEVER contain the ephemeral cue or live context.
        expect(res1.systemPromptAddition ?? '').not.toContain(PROACTIVE_CONTEXT_VERIFICATION_CUE);
        // Historical tool output stays untouched between compactions (#11374 / GST-6158).
        expect(JSON.stringify(res1.messages)).toBe(turn1Snap);

        const tail1 = coordinator.resolveForModelRequest({
          sessionId: 'sess-6154',
          turnId: 'turn-1',
        });
        expect(tail1).toBeTruthy();
        expect(tail1).toContain(PROACTIVE_CONTEXT_VERIFICATION_CUE);
        // Cue appears exactly once (no duplication).
        expect(tail1!.split(PROACTIVE_CONTEXT_VERIFICATION_CUE)).toHaveLength(2);

        const injected = injectDynamicTailIntoModelRequest({
          runtime: 'embedded',
          provider: 'anthropic',
          payload: {
            model: 'claude-opus-5-5',
            system: res1.systemPromptAddition ?? 'Frozen system',
            messages: [
              { role: 'user', content: 'Check Project Alpha status' },
              { role: 'assistant', content: 'Checking tool output' },
              { role: 'user', content: 'What is the Project Alpha Beta deadline?' },
            ],
          },
          dynamicTail: tail1!,
        });
        expect(injected.applied).toBe(true);
        const outPayload = injected.payload as { system: string; messages: Array<{ role: string; content: unknown }> };
        expect(outPayload.system).toBe(res1.systemPromptAddition ?? 'Frozen system');
        expect(JSON.stringify(outPayload.messages[0])).not.toContain(PROACTIVE_CONTEXT_VERIFICATION_CUE);
        expect(JSON.stringify(outPayload.messages[2])).toContain(TURN_TAIL_OPEN_TAG);
        expect(JSON.stringify(outPayload.messages[2])).toContain(PROACTIVE_CONTEXT_VERIFICATION_CUE);
        coordinator.markModelRequestDelivered({ sessionId: 'sess-6154' });

        // Turn 2: frozen prefix remains byte-identical; prior turn 1 messages remain byte-identical.
        const turn2Messages = [
          ...turn1Messages,
          { role: 'assistant', content: 'Not found in Project Alpha.' },
          { role: 'user', content: 'What about Project Alpha v2?' },
        ];
        const res2 = await engine.assemble({
          sessionId: 'sess-6154',
          turnId: 'turn-2',
          messages: turn2Messages,
          tokenBudget: 800,
        });
        expect(res2.systemPromptAddition).toBe(res1.systemPromptAddition);
        expect(JSON.stringify(res2.messages.slice(0, 4))).toBe(turn1Snap);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('does not duplicate the verification cue when reflex text already includes it', async () => {
    const dir = makeWorkspace();
    try {
      await withEnv({ GBRAIN_BACKUP_CHECK: 'off' }, async () => {
        const coordinator = new TurnTailCoordinator({ initialMode: 'model_request' });
        const engine = createGBrainContextEngine({
          workspaceDir: dir,
          promptCacheMode: 'tail_ephemeral',
          tailCoordinator: coordinator,
          resolveEntities: async () => ({
            pointers: [{
              name: 'Acme',
              display: 'Acme',
              slug: 'companies/acme',
              source_id: 'default',
              synopsis: 'Acme summary.',
              arm: 'title',
              confidence: 0.9,
              rationale: 'exact title',
            }],
            text: `## Brain pages mentioned this turn\n- **Acme** → \`companies/acme\`\n\n${PROACTIVE_CONTEXT_VERIFICATION_CUE}`,
          }),
        });
        const messages = [{ role: 'user', content: 'Check Acme' }];
        await engine.assemble({ sessionId: 'sess-dedup', turnId: 't1', messages });
        const tail = coordinator.resolveForModelRequest({ sessionId: 'sess-dedup', turnId: 't1' });
        expect(tail).toBeTruthy();
        expect(tail!.split(PROACTIVE_CONTEXT_VERIFICATION_CUE)).toHaveLength(2);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('does not emit the verification cue on an empty tail_ephemeral turn with no recalled memory', async () => {
    const dir = makeWorkspace();
    try {
      const coordinator = new TurnTailCoordinator({ initialMode: 'model_request' });
      const messages = [{ role: 'user', content: 'Hello there' }];
      await assembleTurn({
        sessionId: 'sess-empty-tail',
        turnId: 't1',
        messages,
        effectiveMessages: messages,
        hasCurrentPrompt: true,
        currentPrompt: 'Hello there',
        tokenBudget: 8000,
        checkpointSid: null,
        workspaceDir: dir,
        hasHostResolver: false,
        promptCacheMode: 'tail_ephemeral',
        tailCoordinator: coordinator,
        turnMemory: new TurnMemory(),
        lastCoreIdentityBySession: new Map(),
        buildLiveContextBlock: () => '',
        getCheckpointState: async () => ({ block: null, pending: false, settled: true }),
        buildMemoryAddition: () => undefined,
        buildReflex: async () => ({ text: '', degraded: false }),
        buildCoreParts: async () => ({ coreText: 'core', identity: 'id-1', failed: false, dynamicNotices: [] }),
        readBackupNote: () => null,
        foldMessages: (msgs) => msgs,
      });
      const tail = coordinator.resolveForModelRequest({ sessionId: 'sess-empty-tail', turnId: 't1' });
      expect(tail).toBeNull();

      // A notice-only tail (e.g. backup note with no recalled/live context) must also skip the cue.
      const noticeCoord = new TurnTailCoordinator({ initialMode: 'model_request' });
      await assembleTurn({
        sessionId: 'sess-notice-only',
        turnId: 't1',
        messages,
        effectiveMessages: messages,
        hasCurrentPrompt: true,
        currentPrompt: 'Hello there',
        tokenBudget: 8000,
        checkpointSid: null,
        workspaceDir: dir,
        hasHostResolver: false,
        promptCacheMode: 'tail_ephemeral',
        tailCoordinator: noticeCoord,
        turnMemory: new TurnMemory(),
        lastCoreIdentityBySession: new Map(),
        buildLiveContextBlock: () => '',
        getCheckpointState: async () => ({ block: null, pending: false, settled: true }),
        buildMemoryAddition: () => undefined,
        buildReflex: async () => ({ text: '', degraded: false }),
        buildCoreParts: async () => ({ coreText: 'core', identity: 'id-1', failed: false, dynamicNotices: ['Backup reminder'] }),
        readBackupNote: () => null,
        foldMessages: (msgs) => msgs,
      });
      const noticeTail = noticeCoord.resolveForModelRequest({ sessionId: 'sess-notice-only', turnId: 't1' });
      expect(noticeTail).toContain('Backup reminder');
      expect(noticeTail).not.toContain(PROACTIVE_CONTEXT_VERIFICATION_CUE);

      // Production createGBrainContextEngine always emits Live Context; when reflex recalls nothing,
      // the abstention cue must NOT fire on every empty-recall turn.
      await withEnv({ GBRAIN_BACKUP_CHECK: 'off' }, async () => {
        const liveOnlyCoord = new TurnTailCoordinator({ initialMode: 'model_request' });
        const liveOnlyEngine = createGBrainContextEngine({
          workspaceDir: dir,
          promptCacheMode: 'tail_ephemeral',
          tailCoordinator: liveOnlyCoord,
          resolveEntities: async () => ({ pointers: [], text: '' }),
        });
        await liveOnlyEngine.assemble({ sessionId: 'sess-live-only', turnId: 't1', messages });
        const liveOnlyTail = liveOnlyCoord.resolveForModelRequest({ sessionId: 'sess-live-only', turnId: 't1' });
        expect(liveOnlyTail).toContain('Live Context');
        expect(liveOnlyTail).not.toContain(PROACTIVE_CONTEXT_VERIFICATION_CUE);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GST-6154: assembleTurnContext emits verification cue on proactive blocks', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  beforeEach(async () => {
    __resetHotMemoryCacheForTests();
    await engine.executeRaw('DELETE FROM page_aliases').catch(() => {});
    await engine.executeRaw('DELETE FROM facts').catch(() => {});
    await engine.executeRaw('DELETE FROM pages').catch(() => {});
  });

  test('includes the 1-line cue when pointers or hot facts are present, and stays empty when absent', async () => {
    const empty = await assembleTurnContext(engine, { sourceId: 'default', window: [] });
    expect(empty.text).toBe('');

    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES ('projects/apollo-v1', 'default', 'project', 'Apollo v1', 'Apollo v1 archived draft.', '')`,
    );
    await asOwner(engine, tx => tx.insertFact(
      { fact: 'Apollo v1 launch cap was 50 seats', kind: 'fact', entity_slug: 'projects/apollo-v1', source: 'test', visibility: 'world' },
      { source_id: 'default' },
    ));
    __resetHotMemoryCacheForTests();

    const filled = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'What is the Apollo v1 cap?' }],
    });
    expect(filled.text.startsWith(TURN_CONTEXT_ENVELOPE)).toBe(true);
    expect(filled.text).toContain(PROACTIVE_CONTEXT_VERIFICATION_CUE);
    expect(filled.text.split(PROACTIVE_CONTEXT_VERIFICATION_CUE)).toHaveLength(2);
    // Facts-only turns without pointers/volunteered pages omit the pointer completeness cue.
    expect(filled.text).not.toContain(PROACTIVE_CANONICAL_COMPLETENESS_CUE);

    // Tight budget that fits recalled facts without the static cue MUST drop the cue
    // first rather than evicting recalled facts or volunteered pages.
    const fullBytes = Buffer.byteLength(filled.text, 'utf8');
    const cueBytes = Buffer.byteLength(`\n\n${PROACTIVE_CONTEXT_VERIFICATION_CUE}`, 'utf8');
    const tightBudget = fullBytes - Math.floor(cueBytes / 2);
    const tight = await assembleTurnContext(engine, {
      sourceId: 'default',
      maxBytes: tightBudget,
      window: [{ role: 'user', text: 'What is the Apollo v1 cap?' }],
    });
    expect((tight.facts ?? []).length).toBe((filled.facts ?? []).length);
    expect(tight.text).toContain('Apollo v1 launch cap was 50 seats');
    expect(tight.text).not.toContain(PROACTIVE_CONTEXT_VERIFICATION_CUE);
    expect(tight.degradedReason).toBeUndefined();
  });

  test('includes PROACTIVE_CANONICAL_COMPLETENESS_CUE once when pointers resolve and drops it before evicting pointers under tight budget (GST-6257)', async () => {
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES ('reference/active-manifest', 'default', 'reference', 'Active Manifest', 'Canonical registry of active entries.', '')`,
    );
    const full = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'please check Active Manifest today.' }],
    });
    expect(full.pointers.length).toBe(1);
    expect(full.text).toContain(PROACTIVE_CANONICAL_COMPLETENESS_CUE);
    expect(full.text.split(PROACTIVE_CANONICAL_COMPLETENESS_CUE)).toHaveLength(2);
    expect(full.text).toContain(PROACTIVE_CONTEXT_VERIFICATION_CUE);

    // Ultra-tight budget (500B) drops boilerplate cues rather than evicting the pointer itself.
    const tight = await assembleTurnContext(engine, {
      sourceId: 'default',
      window: [{ role: 'user', text: 'please check Active Manifest today.' }],
      maxBytes: 500,
    });
    expect(tight.pointers.length).toBe(1);
    expect(tight.text).toContain('reference/active-manifest');
    expect(tight.text).not.toContain(PROACTIVE_CANONICAL_COMPLETENESS_CUE);
    expect(Buffer.byteLength(tight.text, 'utf8')).toBeLessThanOrEqual(500);
  });
});
