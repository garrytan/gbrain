/**
 * Shared post-upgrade warning for retired and retiring off-by-default settings.
 *
 * Covers:
 *   - Clean brains with none of the 28 features active emit zero warnings across
 *     post-upgrade, CLI, stdio MCP, HTTP MCP, and doctor behavior_changes.
 *   - Every one of the 28 COO-approved features warns when switched on across
 *     DB config, host config.json, env, and skill-loading.json.
 *   - Every owner-specified do-not-warn boundary stays silent (triage/conflict,
 *     memory.auto_writeback=off, dream.drift companion keys, secrets.on_push,
 *     search.relational_rerank_pin=3, memory_moment.correction_mode=draft_only).
 *   - One-time per (brain × channel × active id:state) delivery, automatic
 *     re-delivery when state flips from 'announced' to 'removed', and HTTP
 *     remote redaction (no local clear commands, actor='host_admin').
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import {
  RETIRED_FEATURE_WARNINGS,
  RETIRED_NOTICE_CODE,
  retiredFeaturesNotice,
  type RetiredFeatureSpec,
} from '../src/core/retired-feature-warnings.ts';
import {
  __resetRetiredFeaturesNoticeForTests,
  detectActiveRetiredFeatures,
  printRetiredFeaturesUpgradeNotice,
  takeHttpRetiredFeaturesNotice,
  takeLocalRetiredFeaturesNotice,
} from '../src/cli/retired-feature-warnings-delivery.ts';
import { checkBehaviorChanges } from '../src/commands/doctor/checks/behavior-changes.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { emptyHome, envForFile } from './helpers/with-env.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

function fakeEngine(entries: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(entries));
  return {
    getConfig: async (key: string) => store.get(key) ?? null,
    setConfig: async (key: string, value: string) => { store.set(key, value); },
    store,
  };
}

const tempRoot = emptyHome();
envForFile({ GBRAIN_HOME: tempRoot });

describe('retired-feature-warnings', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  beforeEach(async () => {
    __resetRetiredFeaturesNoticeForTests();
    await resetPgliteState(engine);
  });

  afterAll(async () => {
    await engine.disconnect();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test('clean brain emits zero warnings across every surface', async () => {
    const eng = fakeEngine({});
    const active = await detectActiveRetiredFeatures(eng, {
      cfg: null,
      env: {},
      skillLoadingLedgerPath: join(tempRoot, 'missing-ledger.json'),
    });
    expect(active).toEqual([]);
    expect(retiredFeaturesNotice(active)).toBeNull();
    expect(await takeLocalRetiredFeaturesNotice(eng, 'cli', { cfg: null, brainKey: 'clean', env: {} })).toBeNull();
    expect(await takeHttpRetiredFeaturesNotice(eng, 'client-a', { cfg: null, brainKey: 'clean', env: {} })).toBeNull();
    const logs: string[] = [];
    const warnings: string[] = [];
    const printed = await printRetiredFeaturesUpgradeNotice(eng, null, { env: {}, warnings, log: l => logs.push(l) });
    expect(printed).toEqual([]);
    expect(logs).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test('every announced or removed feature is covered and every spec warns when switched on', async () => {
    const coveredRows = new Set(RETIRED_FEATURE_WARNINGS.map(s => s.row));
    expect([...coveredRows].sort((a, b) => a - b)).toEqual([
      3, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48,
    ]);
    // Former row 31 (search.relational_rerank_pin) is default-ON=3 and must stay excluded.
    expect(coveredRows.has(31)).toBe(false);

    const cases: Array<{ id: string; db?: Record<string, string>; cfg?: GBrainConfig | null; env?: Record<string, string>; ledger?: object[] }> = [
      { id: 'memory_moment_select_or_silent', db: { 'memory_moment.select_or_silent': 'true' } },
      { id: 'memory_moment_select_or_silent', env: { GBRAIN_MEMORY_MOMENT_SELECT_OR_SILENT: '1' } },
      { id: 'decide_slot_recall_needed', db: { 'decide.slots.recall_needed.mode': 'on' } },
      { id: 'decide_slot_recall_needed', db: { 'decide.slots.recall_needed.mode': 'shadow' } },
      { id: 'decide_slot_rerank', db: { 'decide.slots.rerank.mode': 'on' } },
      { id: 'decide_slot_intent', db: { 'decide.slots.intent.mode': 'shadow' } },
      { id: 'decide_slot_evidence', db: { 'decide.slots.evidence.mode': 'on' } },
      { id: 'decide_slot_answerable', db: { 'decide.slots.answerable.mode': 'on' } },
      { id: 'decide_slot_injection', db: { 'decide.slots.injection.mode': 'shadow' } },
      { id: 'decide_slot_grounding', db: { 'decide.slots.grounding.mode': 'on' } },
      { id: 'memory_moment_bounded_response', db: { 'memory_moment.bounded_response': 'true' } },
      { id: 'memory_moment_pre_action_check', db: { 'memory_moment.pre_action_check': '1' } },
      { id: 'memory_moment_rule_resolution', db: { 'memory_moment.rule_resolution': 'yes' } },
      ...['true', 'yes', '1', 'on'].map(value => ({ id: 'cycle_enrich_thin', db: { 'cycle.enrich_thin.enabled': value } })),
      { id: 'dream_drift', db: { 'dream.drift.enabled': 'true' } },
      { id: 'dream_attribution_checks', db: { 'dream.attribution_checks': 'true' } },
      { id: 'cycle_synthesize_people', db: { 'cycle.synthesize_people.enabled': 'true' } },
      { id: 'conversation_parser_llm_fallback', db: { 'conversation_parser.llm_fallback_enabled': 'true' } },
      { id: 'skillopt', db: { 'skillopt.capture_enabled': 'true' } },
      { id: 'skillopt', db: { 'skillopt.allowed_skills': '["demo-skill"]' } },
      { id: 'search_autocut', db: { 'search.autocut': 'true' } },
      { id: 'search_expansion', db: { 'search.expansion': 'on' } },
      { id: 'search_crag', db: { 'search.crag_escalation': 'true' } },
      { id: 'search_crag', db: { 'search.crag_think': '1' } },
      { id: 'search_reranker_gate', db: { 'search.reranker.gate': 'shadow' } },
      { id: 'search_adaptive_return', db: { 'search.adaptive_return': 'true' } },
      { id: 'search_adaptive_return', cfg: { search: { adaptive_return: true } } as GBrainConfig },
      { id: 'search_relational_orient_onehop', db: { 'search.relational_orient_onehop': 'true' } },
      { id: 'search_diverse_pool_depth', db: { 'search.diverse_pool_depth': '20' } },
      { id: 'search_keyword_arm_confidence_floor', db: { 'search.keyword_arm_confidence_floor': '0.35' } },
      { id: 'search_floor_ratio', db: { 'search.floor_ratio': '0.2' } },
      { id: 'search_cross_modal_llm_intent', db: { 'search.cross_modal.llm_intent': 'true' } },
      ...['alias_token_hop', 'keyword_phrase', 'title_qualified', 'supersession_promote', 'entity_anchoring', 'qualified_aliases'].map(name => ({ id: `search_${name}`, db: { [`search.${name}`]: 'true' } })),
      { id: 'search_supersession_promote', env: { GBRAIN_SEARCH_SUPERSESSION_PROMOTE: '1' } },
      { id: 'setup_skill_loading', env: { GBRAIN_SKILL_LOADING: 'spring' } },
      { id: 'setup_skill_loading', ledger: [{ harness: 'claude-code', mode: 'spring', status: 'installed' }] },
      { id: 'memory_auto_writeback', db: { 'memory.auto_writeback': 'salient' } },
      { id: 'memory_auto_writeback', db: { 'memory.auto_writeback': 'all' } },
      { id: 'line_grammar', db: { 'line_grammar.enabled': 'true' } },
      { id: 'writer_lint_on_put_page', db: { 'writer.lint_on_put_page': 'true' } },
      { id: 'gmail_redact_credentials', db: { 'google.gmail.redact_credentials': 'YES' } },
      { id: 'secrets_on_write', cfg: { secrets: { on_write: 'block' } } as GBrainConfig },
      { id: 'secrets_on_write', cfg: { secrets: { on_write: 'redact' } } as GBrainConfig },
      { id: 'secrets_on_write', cfg: { secrets: { on_write: 'strict-typo' as 'block' } } as GBrainConfig },
    ];

    for (const [idx, c] of cases.entries()) {
      const ledgerPath = join(tempRoot, `ledger-${idx}.json`);
      if (c.ledger) writeFileSync(ledgerPath, JSON.stringify(c.ledger));
      const active = await detectActiveRetiredFeatures(fakeEngine(c.db ?? {}), {
        cfg: c.cfg ?? null,
        env: c.env ?? {},
        skillLoadingLedgerPath: ledgerPath,
      });
      expect(active.map(a => a.id)).toContain(c.id);
    }
  });

  test('do-not-warn boundaries stay completely silent', async () => {
    const ledgerPath = join(tempRoot, 'ledger-off.json');
    writeFileSync(ledgerPath, JSON.stringify([{ harness: 'claude-code', mode: 'off', status: 'removed' }]));
    const eng = fakeEngine({
      // Decide keys that stay or are companion-only
      'decide.slots.triage.mode': 'on',
      'decide.slots.conflict.mode': 'on',
      'decide.slots.recall_needed.mode': 'off',
      'decide.slots.recall_needed.suppress_below': '0.1',
      'decide.slots.rerank.threshold': '0.5',
      'decide.provider': 'typesafe:jev-1.13.0',
      'search.reranker.model': 'typesafe:jev-1.13.0',
      // memory.auto_writeback off is an explicit opt-out
      'memory.auto_writeback': 'off',
      // dream.drift companion keys & non-exact values must not warn
      'dream.drift.enabled': '1',
      'dream.drift.auto_update': 'true',
      'dream.drift.lookback_days': '30',
      'dream.drift.max_per_cycle': '20',
      'dream.drift.budget': '1.0',
      'models.drift': 'openai:gpt-6.3-astra',
      // Default-ON search.relational_rerank_pin excluded
      'search.relational_rerank_pin': '3',
      // Default-ON correction_mode excluded
      'memory_moment.correction_mode': 'draft_only',
      // Explicit off / zero values
      'search.reranker.gate': 'off',
      'search.diverse_pool_depth': '0',
      'search.keyword_arm_confidence_floor': 'off',
      'skillopt.allowed_skills': '[]',
      'google.gmail.redact_credentials': 'false',
      'search.alias_token_hop': 'false',
      'search.keyword_phrase': 'off',
      'search.supersession_promote': 'false',
    });
    const active = await detectActiveRetiredFeatures(eng, {
      cfg: { secrets: { on_push: 'redact', on_write: 'off' } } as GBrainConfig,
      env: { GBRAIN_SKILL_LOADING: 'off', GBRAIN_MEMORY_MOMENT_SELECT_OR_SILENT: '0' },
      skillLoadingLedgerPath: ledgerPath,
    });
    expect(active).toEqual([]);
  });

  test('one-time local delivery, announced -> removed re-delivery, and HTTP remote redaction', async () => {
    const eng = fakeEngine({ 'dream.drift.enabled': 'true' });

    const firstCli = await takeLocalRetiredFeaturesNotice(eng, 'cli', { cfg: null, brainKey: 'b-drift', env: {} });
    expect(firstCli?.code).toBe(RETIRED_NOTICE_CODE);
    expect(firstCli?.why).toContain('will be removed and ignored from the version that removes the feature');
    expect(firstCli?.why).toContain('Ask your agent which of your predictions and opinions newer notes contradict');
    expect(firstCli?.why).toContain('gbrain config unset dream.drift.enabled');

    // Second call (even after process cache reset) stays silent due to on-disk marker
    __resetRetiredFeaturesNoticeForTests();
    expect(await takeLocalRetiredFeaturesNotice(eng, 'cli', { cfg: null, brainKey: 'b-drift', env: {} })).toBeNull();

    // Flipping the same feature from 'announced' to 'removed' delivers once more
    const removedSpecs: RetiredFeatureSpec[] = RETIRED_FEATURE_WARNINGS.map(s =>
      s.id === 'dream_drift' ? { ...s, state: 'removed' } : s
    );
    const afterRemoval = await takeLocalRetiredFeaturesNotice(eng, 'cli', {
      cfg: null,
      brainKey: 'b-drift',
      env: {},
      specs: removedSpecs,
    });
    expect(afterRemoval?.code).toBe(RETIRED_NOTICE_CODE);
    expect(afterRemoval?.why).toContain('was removed and is ignored');
    expect(await takeLocalRetiredFeaturesNotice(eng, 'cli', {
      cfg: null,
      brainKey: 'b-drift',
      env: {},
      specs: removedSpecs,
    })).toBeNull();

    // HTTP remote redaction: omits local clear command and marks actor as host_admin, once per client
    const httpA = await takeHttpRetiredFeaturesNotice(eng, 'client-a', { cfg: null, brainKey: 'b-drift', env: {} });
    expect(httpA?.code).toBe(RETIRED_NOTICE_CODE);
    expect(httpA?.fix?.actor).toBe('host_admin');
    expect(httpA?.why).not.toContain('Clear:');
    expect(await takeHttpRetiredFeaturesNotice(eng, 'client-a', { cfg: null, brainKey: 'b-drift', env: {} })).toBeNull();
    // Different HTTP client still gets its own one-time notice
    const httpB = await takeHttpRetiredFeaturesNotice(eng, 'client-b', { cfg: null, brainKey: 'b-drift', env: {} });
    expect(httpB?.code).toBe(RETIRED_NOTICE_CODE);
  });

  test('bulk config snapshot & session-level dedupe avoid repeated DB scans on subsequent calls', async () => {
    let getAllCalls = 0;
    let getConfigCalls = 0;
    const store = new Map<string, string>();
    const countedEngine = {
      getAllConfig: async () => {
        getAllCalls++;
        return Object.fromEntries(store.entries());
      },
      getConfig: async (key: string) => {
        getConfigCalls++;
        return store.get(key) ?? null;
      },
      setConfig: async (key: string, value: string) => {
        store.set(key, value);
      },
    };

    // Clean brain: first stdio call issues 1 bulk snapshot (0 serial getConfig), second issues 0 DB queries
    expect(await takeLocalRetiredFeaturesNotice(countedEngine, 'stdio', { cfg: null, brainKey: 'perf-clean', env: {} })).toBeNull();
    expect(getAllCalls).toBe(1);
    expect(getConfigCalls).toBe(0);
    expect(await takeLocalRetiredFeaturesNotice(countedEngine, 'stdio', { cfg: null, brainKey: 'perf-clean', env: {} })).toBeNull();
    expect(getAllCalls).toBe(1);
    expect(getConfigCalls).toBe(0);

    // Active HTTP brain: 1 bulk snapshot serves detection + HTTP shown ledger; repeat call issues 0 DB queries
    store.set('dream.drift.enabled', 'true');
    const http1 = await takeHttpRetiredFeaturesNotice(countedEngine, 'client-perf', { cfg: null, brainKey: 'perf-http', env: {} });
    expect(http1?.code).toBe(RETIRED_NOTICE_CODE);
    expect(getAllCalls).toBe(2);
    expect(getConfigCalls).toBe(0);
    expect(await takeHttpRetiredFeaturesNotice(countedEngine, 'client-perf', { cfg: null, brainKey: 'perf-http', env: {} })).toBeNull();
    expect(getAllCalls).toBe(2);
    expect(getConfigCalls).toBe(0);
  });

  test('env/file opt-outs override DB true and clear commands match the active storage plane', async () => {
    // Explicit env opt-outs suppress DB true (matching memory-moment runtime precedence)
    const envOptOut = await detectActiveRetiredFeatures(
      fakeEngine({
        'memory_moment.pre_action_check': 'true',
        'memory_moment.rule_resolution': 'true',
        'memory_moment.bounded_response': 'true',
        'memory_moment.select_or_silent': 'true',
        'search.adaptive_return': 'true',
      }),
      {
        cfg: { search: { adaptive_return: false } } as GBrainConfig,
        env: {
          GBRAIN_MEMORY_MOMENT_PRE_ACTION_CHECK: 'off',
          GBRAIN_MEMORY_MOMENT_RULE_RESOLUTION: '0',
          GBRAIN_MEMORY_MOMENT_BOUNDED_RESPONSE: 'false',
          GBRAIN_MEMORY_MOMENT_SELECT_OR_SILENT: 'no',
        },
        skillLoadingLedgerPath: join(tempRoot, 'missing-ledger.json'),
      },
    );
    expect(envOptOut).toEqual([]);

    // File-only search.adaptive_return & env-only memory_moment / skill-loading report plane-accurate clear commands
    const nonDb = await detectActiveRetiredFeatures(
      fakeEngine({ 'memory_moment.pre_action_check': 'true' }),
      {
        cfg: { search: { adaptive_return: true } } as GBrainConfig,
        env: {
          GBRAIN_MEMORY_MOMENT_SELECT_OR_SILENT: '1',
          GBRAIN_MEMORY_MOMENT_PRE_ACTION_CHECK: '1',
          GBRAIN_SKILL_LOADING: 'spring',
        },
        skillLoadingLedgerPath: join(tempRoot, 'missing-ledger.json'),
      },
    );
    const byId = new Map(nonDb.map(a => [a.id, a]));
    expect(byId.get('search_adaptive_return')?.plane).toBe('file');
    expect(byId.get('search_adaptive_return')?.clearCommand).toBe('remove search.adaptive_return from ~/.gbrain/config.json');
    expect(byId.get('memory_moment_select_or_silent')?.plane).toBe('env');
    expect(byId.get('memory_moment_select_or_silent')?.clearCommand).toBe('unset GBRAIN_MEMORY_MOMENT_SELECT_OR_SILENT');
    expect(byId.get('memory_moment_pre_action_check')?.plane).toBe('env');
    expect(byId.get('memory_moment_pre_action_check')?.clearCommand).toBe('unset GBRAIN_MEMORY_MOMENT_PRE_ACTION_CHECK && gbrain config unset memory_moment.pre_action_check');
    expect(byId.get('setup_skill_loading')?.plane).toBe('env');
    expect(byId.get('setup_skill_loading')?.clearCommand).toBe('unset GBRAIN_SKILL_LOADING');
  });

  test('PGLite end-to-end: doctor warn, post-upgrade banner, and MCP stdio + HTTP dispatch delivery', async () => {
    // Clean brain: doctor ok, no retired notice on MCP
    const cleanDoc = await checkBehaviorChanges(engine, { cfg: null, brainKey: 'pg-clean' });
    expect(cleanDoc.status).toBe('ok');

    // Enable two retired settings (DB + host config)
    await engine.setConfig('memory.auto_writeback', 'salient');
    const hostCfg = { secrets: { on_write: 'redact' } } as GBrainConfig;

    // Doctor warns with both entries
    const warnDoc = await checkBehaviorChanges(engine, { cfg: hostCfg, brainKey: 'pg-active' });
    expect(warnDoc.status).toBe('warn');
    expect(warnDoc.message).toContain('memory.auto_writeback');
    expect(warnDoc.message).toContain('secrets.on_write');

    // Post-upgrade banner prints both and populates report warnings
    const logs: string[] = [];
    const warnings: string[] = [];
    const printed = await printRetiredFeaturesUpgradeNotice(engine, hostCfg, { env: {}, warnings, log: l => logs.push(l) });
    expect(printed.map(p => p.id)).toEqual(['memory_auto_writeback', 'secrets_on_write']);
    expect(warnings).toHaveLength(2);
    expect(logs.join('\n')).toContain('2 retired or retiring settings are switched on');

    // MCP stdio dispatch delivers retired_features notice once
    const stdioRes1 = await dispatchToolCall(engine, 'get_stats', {}, {
      transport: 'stdio',
      remote: true,
      sourceId: 'default',
      config: hostCfg,
    });
    const retiredBlocks1 = stdioRes1.content.filter(c => c.text.includes('[gbrain notice retired_features'));
    expect(retiredBlocks1).toHaveLength(1);
    expect(retiredBlocks1[0]!.text).toContain('memory.auto_writeback');
    expect(retiredBlocks1[0]!.text).toContain('secrets.on_write');

    const stdioRes2 = await dispatchToolCall(engine, 'get_stats', {}, {
      transport: 'stdio',
      remote: true,
      sourceId: 'default',
      config: hostCfg,
    });
    expect(stdioRes2.content.filter(c => c.text.includes('[gbrain notice retired_features'))).toHaveLength(0);

    // MCP HTTP dispatch delivers remote-redacted retired_features notice once per client
    const httpRes1 = await dispatchToolCall(engine, 'get_stats', {}, {
      transport: 'http',
      remote: true,
      sourceId: 'default',
      config: hostCfg,
      auth: { token: 'test-token', clientId: 'mcp-http-client-1', scopes: ['admin'] },
    });
    const httpBlocks1 = httpRes1.content.filter(c => c.text.includes('[gbrain notice retired_features'));
    expect(httpBlocks1).toHaveLength(1);
    expect(httpBlocks1[0]!.text).not.toContain('Clear:');

    const httpRes2 = await dispatchToolCall(engine, 'get_stats', {}, {
      transport: 'http',
      remote: true,
      sourceId: 'default',
      config: hostCfg,
      auth: { token: 'test-token', clientId: 'mcp-http-client-1', scopes: ['admin'] },
    });
    expect(httpRes2.content.filter(c => c.text.includes('[gbrain notice retired_features'))).toHaveLength(0);
  });
});
