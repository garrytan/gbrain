/**
 * #13349: every on/off setting reads `true`, `on`, `yes`, `1`, `false`, `off`, `no` and `0` the same way, and
 * `gbrain config set` refuses any other word.
 *
 * `config set dream.synthesize.enabled off` printed `Set`, and the paid phase ran the next night; `config set
 * search.reranker.enabled on` turned the reranker off. A value stored before the upgrade must not start paid work
 * or open access: that setting stays off, and doctor names it. No provider is called here.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import { configSwitchWordsEntry } from '../src/commands/doctor/checks/config-switch-words.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { membersReadLineageOn } from '../src/core/access/lineage.ts';
import { KNOWN_CONFIG_KEYS, KNOWN_CONFIG_KEY_PREFIXES, loadConfigWithEngine } from '../src/core/config.ts';
import { CONFIG_SWITCHES, configSwitch, onOffWord, storedSwitchProblems, switchValueToStore, switchWord } from '../src/core/config-switches.ts';
import { runPhaseDrift } from '../src/core/cycle/drift.ts';
import { resolvePackPhaseGate } from '../src/core/cycle/pack-phase-gate.ts';
import { runPhasePatterns } from '../src/core/cycle/patterns.ts';
import { loadSynthConfig } from '../src/core/cycle/synthesize.ts';
import { conversationPagesOptedIn } from '../src/core/cycle/transcript-discovery.ts';
import { isLoopsExtractionEnabled } from '../src/core/google/loops-extract.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { resetWriteSwitches, readWriteSwitches } from '../src/core/persistence/switches.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseStandingQuestions } from '../src/core/questions/phase.ts';
import { KNOB_CONFIG_KEY, MODE_BUNDLES, loadOverridesFromConfig, resolveSearchMode, type ModeBundle } from '../src/core/search/mode.ts';
import { ON_OFF_WORDS, scanConfigReads } from './helpers/config-reader-scan.ts';
import { keylessDreamTest } from './helpers/keyless-dream-test.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const ROOT = join(import.meta.dir, '..');
const ON = ['true', 'on', 'yes', '1', 'ON', ' Yes '];
const OFF = ['false', 'off', 'no', '0', 'OFF', ' No '];
const KEYS = Object.keys(CONFIG_SWITCHES);

let engine: PGLiteEngine;
let corpus: string;
let printed: string[] = [];
let spies: Array<{ mockRestore(): void }> = [];

beforeAll(async () => {
  corpus = mkdtempSync(join(tmpdir(), 'gbrain-switch-words-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(corpus, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetPgliteState(engine);
  printed = [];
  const keep = (...parts: unknown[]) => { printed.push(parts.join(' ')); };
  spies = [spyOn(console, 'log').mockImplementation(keep), spyOn(console, 'error').mockImplementation(keep)];
});
afterEach(() => { for (const spy of spies) spy.mockRestore(); });

const set = (key: string, value: string) => runConfig(engine, ['set', key, value]);
const reasonOf = (result: { details?: unknown }) => (result.details as { reason?: string } | undefined)?.reason;
const doctor = async () => ((await configSwitchWordsEntry.run({ engine } as unknown as DoctorContext)) as Check[])[0]!;

async function refused(key: string, value: string): Promise<{ exit: number | undefined; output: string }> {
  let exit: number | undefined;
  const written: string[] = [];
  const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => { exit = code ?? 0; throw new Error('EXIT'); }) as never);
  const writes = [process.stdout, process.stderr].map(stream => spyOn(stream, 'write').mockImplementation(((text: string) => { written.push(String(text)); return true; }) as never));
  try { await set(key, value); } catch (e) { if ((e as Error).message !== 'EXIT') throw e; } finally { exitSpy.mockRestore(); for (const w of writes) w.mockRestore(); }
  return { exit, output: [...printed, ...written].join('\n') };
}

/** Every place the reported switches are read for real. */
const RUNS: Record<string, () => Promise<boolean>> = {
  'dream.synthesize.enabled': async () => { await engine.setConfig('dream.synthesize.session_corpus_dir', corpus); return (await loadSynthConfig(engine)).enabled; },
  'cycle.standing_questions.enabled': async () => reasonOf(await runPhaseStandingQuestions(engine, { dryRun: true })) !== 'disabled',
  'dream.synthesize.conversation_pages': () => conversationPagesOptedIn(engine),
  'dream.patterns.enabled': async () => reasonOf(await runPhasePatterns(engine, { brainDir: null, dryRun: true })) !== 'disabled',
  'dream.drift.enabled': async () => (await runPhaseDrift(engine, { dryRun: true })).status === 'complete',
  'cycle.extract_atoms.enabled': async () => { await engine.setConfig('schema_pack', 'gbrain-creator'); return !(await resolvePackPhaseGate(engine, 'extract_atoms')).consent_required; },
  'loops.extraction_enabled': () => isLoopsExtractionEnabled(engine),
};
const UNSET: Record<string, boolean> = {
  'dream.synthesize.enabled': true, 'cycle.standing_questions.enabled': true, 'dream.synthesize.conversation_pages': false, 'dream.patterns.enabled': true,
  'dream.drift.enabled': false, 'cycle.extract_atoms.enabled': false, 'loops.extraction_enabled': true,
};
/** What an `on` stored by an older release did; the upgrade must not change it. */
const STORED_ON_BEFORE: Record<string, boolean> = { ...UNSET, 'dream.patterns.enabled': false };

describe('paid phases', () => {
  for (const [key, running] of Object.entries(RUNS)) {
    keylessDreamTest(`${key}: unset keeps its default, an off word stops it, an on word starts it`, async () => {
      expect(await running()).toBe(UNSET[key]!);
      for (const word of ['off', 'no', '0', 'OFF', 'false']) {
        await engine.setConfig(key, word);
        expect(await running(), `stored ${word}`).toBe(false);
        await set(key, word);
        expect(await running(), `set ${word}`).toBe(false);
      }
      for (const word of ['on', 'yes', '1', 'ON', 'true']) {
        await set(key, word);
        expect(await running(), `set ${word}`).toBe(true);
      }
    }, 60_000);

    keylessDreamTest(`${key}: an on word stored before the upgrade starts nothing new`, async () => {
      for (const word of ['on', 'yes', '', ' ', ' true ']) {
        await engine.setConfig(key, word);
        const padded = word === ' true ' && key === 'dream.synthesize.conversation_pages'; // that reader already trimmed
        expect(await running(), `stored '${word}'`).toBe(padded || STORED_ON_BEFORE[key]!);
      }
    }, 60_000);
  }

  test('turning one on says that it costs money, turning it off does not', async () => {
    await set('dream.drift.enabled', 'on');
    expect(printed.join('\n')).toContain('Set dream.drift.enabled = true');
    expect(printed.join('\n')).toContain('This costs money: the nightly cycle pays your chat model');
    printed = [];
    await set('dream.drift.enabled', 'off');
    expect(printed.join('\n')).toContain('Set dream.drift.enabled = false');
    expect(printed.join('\n')).not.toContain('costs money');
  });
});

describe('search', () => {
  const knobs = (Object.keys(KNOB_CONFIG_KEY) as Array<keyof ModeBundle>).filter(knob => typeof MODE_BUNDLES.balanced[knob] === 'boolean');
  const resolved = (knob: keyof ModeBundle, key: string, stored: string) => resolveSearchMode({ mode: 'balanced', overrides: loadOverridesFromConfig({ [key]: stored }) })[knob];

  test('the mode has the switches this covers', () => {
    for (const knob of ['reranker_enabled', 'expansion', 'cache_enabled', 'autocut'] as const) expect(knobs).toContain(knob);
    expect(knobs.length).toBeGreaterThanOrEqual(12);
  });

  for (const knob of knobs) {
    const key = KNOB_CONFIG_KEY[knob] as string;
    test(`${key} takes every word`, () => {
      for (const word of ON) expect(resolved(knob, key, (switchValueToStore(key, word) as { value: string }).value), word).toBe(true as never);
      for (const word of OFF) expect(resolved(knob, key, word), word).toBe(false as never);
      if (!configSwitch(key)?.costs) {
        for (const word of ON) expect(resolved(knob, key, word), `stored ${word}`).toBe(true as never);
        expect(resolved(knob, key, 'enabled')).toBe(MODE_BUNDLES.balanced[knob]);
      }
    });
  }

  test('a reranker stored as on by an older release stays off until it is set again', async () => {
    expect(MODE_BUNDLES.balanced.reranker_enabled).toBe(true);
    for (const word of ['on', 'yes']) expect(resolved('reranker_enabled', 'search.reranker.enabled', word)).toBe(false);
    for (const word of ['true', 'TRUE', '1']) expect(resolved('reranker_enabled', 'search.reranker.enabled', word)).toBe(true);
    await set('search.reranker.enabled', 'on');
    expect(resolved('reranker_enabled', 'search.reranker.enabled', (await engine.getConfig('search.reranker.enabled'))!)).toBe(true);
  });

  test('a blank or padded value stored by an older release turns on no paid search step', () => {
    const paid = knobs.filter(knob => configSwitch(KNOB_CONFIG_KEY[knob] as string)?.costs);
    for (const knob of ['reranker_enabled', 'expansion', 'unified_multimodal'] as const) expect(paid).toContain(knob);
    for (const knob of paid) for (const word of ['', ' ', ' true ', '1 ']) expect(resolved(knob, KNOB_CONFIG_KEY[knob] as string, word), `${knob} '${word}'`).toBe(false as never);
  });

  test('search.mcp_keyword_only keeps the query from the embedding provider', async () => {
    let calls = 0;
    configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test-placeholder' } } as never);
    __setEmbedTransportForTests((async () => { calls++; throw new Error('stub: no embedding'); }) as never);
    const search = operations.find(op => op.name === 'search')!;
    const ctx = { engine, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
    try {
      await search.handler(ctx, { query: 'quarterly planning notes' });
      expect(calls).toBeGreaterThan(0);
      for (const word of ['on', 'yes', '1', 'true']) {
        calls = 0;
        await engine.setConfig('search.mcp_keyword_only', word);
        await search.handler(ctx, { query: `quarterly planning notes ${word}` });
        expect(calls, word).toBe(0);
      }
    } finally { __setEmbedTransportForTests(null); resetGateway(); }
  }, 60_000);
});

describe('settings that open access', () => {
  test('a stored word that opened nothing opens nothing after the upgrade; setting it does', async () => {
    for (const word of ['on', 'yes', 'true']) {
      await engine.setConfig('access.members_read_lineage', word);
      expect(await membersReadLineageOn(engine), word).toBe(false);
    }
    await set('access.members_read_lineage', 'on');
    expect(await membersReadLineageOn(engine)).toBe(true);
    await set('access.members_read_lineage', 'off');
    expect(await membersReadLineageOn(engine)).toBe(false);
  });

  test('search.remote_private_pages keeps its own words', () => {
    for (const word of ['visible', 'true', '1']) expect(switchWord('search.remote_private_pages', word), word).toBe(true);
    for (const word of ['on', 'yes', 'private', 'anything', ' visible ', 'VISIBLE', 'TRUE']) expect(switchWord('search.remote_private_pages', word), word).not.toBe(true);
    expect(switchValueToStore('search.remote_private_pages', 'visible')).toEqual({ value: 'visible' });
    expect(switchValueToStore('search.remote_private_pages', 'private')).toEqual({ value: 'private' });
  });
});

describe('gbrain config set', () => {
  test('every switch stores a spelling that reads back as what was typed', () => {
    for (const key of KEYS) {
      for (const [words, meant] of [[ON, true], [OFF, false]] as const) {
        for (const word of words) {
          const stored = switchValueToStore(key, word) as { value: string };
          expect(switchWord(key, stored.value) ?? onOffWord(stored.value) ?? false, `${key} ${word} -> ${stored.value}`).toBe(meant);
        }
      }
      expect(switchValueToStore(key, 'enabled'), key).toHaveProperty('refusal');
    }
  });

  test.each(['dream.synthesize.enabled', 'search.reranker.enabled', 'embedding_disabled', 'sync.include_working_tree', 'connectors.chatgpt.auto_sync'])('%s refuses a word that is neither on nor off', async (key) => {
    const { exit, output } = await refused(key, 'enabled');
    expect(exit).toBe(key === 'embedding_disabled' ? 1 : 2); // it exited 1 before
    expect(output).toContain(`${key} must be true or false`);
    expect(output).toContain('Nothing was written');
    expect(await engine.getConfig(key)).toBeNull();
  });

  test('no listed switch has a check of its own that refuses on or off', async () => {
    const locked: string[] = [];
    await withEnv({ GBRAIN_HOME: corpus }, async () => {
      for (const key of KEYS) {
        for (const word of ['true', 'false']) {
          printed = [];
          const { exit, output } = await refused(key, word);
          if (exit) locked.push(`${key} ${word}: ${output.trim()}`);
        }
      }
    });
    expect(locked).toEqual([]);
  });

  test('what agents may do to core pages keeps its own three words', async () => {
    for (const mode of ['allow', 'notify', 'refuse']) {
      await set('memory.core.remote_edit', mode);
      expect(await engine.getConfig('memory.core.remote_edit')).toBe(mode);
      expect((await doctor()).status).toBe('ok');
    }
    expect((await refused('memory.core.remote_edit', 'true')).output).toContain('must be allow, notify or refuse');
  });

  test('a setting with modes still takes its modes', async () => {
    await set('apple_contacts.write', 'dry_run');
    expect(await engine.getConfig('apple_contacts.write')).toBe('dry_run');
    expect(configSwitch('memory.auto_writeback')).toBeUndefined();
  });
});

describe('readers outside getConfig', () => {
  test('a write switch that is off by default is not turned on by no or off', async () => {
    for (const word of ['no', 'off', '0', 'false']) {
      await engine.setConfig('persistence.single_consumer', word);
      resetWriteSwitches();
      expect((await readWriteSwitches(engine)).single_consumer, word).toBe(false);
    }
  });

  test('a typo never turns PII scrubbing off, and off does', async () => {
    await engine.setConfig('eval.scrub_pii', 'tru');
    expect((await loadConfigWithEngine(engine, { engine: 'pglite' }))?.eval?.scrub_pii).toBeUndefined();
    await engine.setConfig('eval.scrub_pii', 'off');
    expect((await loadConfigWithEngine(engine, { engine: 'pglite' }))?.eval?.scrub_pii).toBe(false);
  });

  test('image text reading stored as on is not started by the upgrade', async () => {
    await engine.setConfig('embedding_image_ocr', 'on');
    expect((await loadConfigWithEngine(engine, { engine: 'pglite' }))?.embedding_image_ocr).toBe(false);
  });
});

describe('doctor config_switch_words', () => {
  test('is quiet while every word reads', async () => {
    await engine.setConfig('dream.drift.enabled', 'off');
    await engine.setConfig('facts.extraction_enabled', 'yes');
    expect((await doctor()).status).toBe('ok');
  });

  test('names a held paid setting, its command and what it costs', async () => {
    await engine.setConfig('dream.drift.enabled', 'on');
    await engine.setConfig('auto_link', 'maybe');
    const check = await doctor();
    expect(check.status).toBe('warn');
    expect(check.message).toContain("dream.drift.enabled is stored as 'on'");
    expect(check.message).toContain('gbrain config set dream.drift.enabled true');
    expect(check.message).toContain('costs money');
    expect(check.message).toContain("auto_link is stored as 'maybe', which is neither on nor off");
    await set('dream.drift.enabled', 'on');
    await set('auto_link', 'off');
    expect((await doctor()).status).toBe('ok');
  });

  test('finds each kind in a snapshot', () => {
    expect(storedSwitchProblems({ 'dream.patterns.enabled': 'yes', 'search.expansion': 'nope', 'search.remote_private_pages': 'private', 'search.mode': 'balanced', auto_link: '' }))
      .toEqual([expect.objectContaining({ key: 'dream.patterns.enabled', kind: 'held' }), expect.objectContaining({ key: 'search.expansion', kind: 'unknown' })]);
  });
});

/** Migration v235 reads the words of the release that shipped it; its three settings have the same words in CONFIG_SWITCHES. */
const SHIPPED_MIGRATION = 'src/core/questions/auto-think-migration.ts';
/** Rows gbrain writes itself and compares with the one word it wrote. */
const MARKERS = ['memory.auto_writeback_notice_shown', 'search.mode_upgrade_notice_shown', 'mcp.publish_skills_prompted', 'minions.ttl_notice_shown'];
/** Read in one loop with an on/off sibling; each has its own number check. */
const NOT_ON_OFF = ['memory.core.max_chars', 'memory.core.remote_edit', 'memory.pressure.context_window', 'memory.pressure.warn_ratio'];
/**
 * decide.* has its own list of keys and values (core/ai/decide/config.ts); `config set` refuses other words there.
 * The Memorable relay is a consent switch: only an on word plus the prompt turns it on, anything else revokes consent.
 */
const OWN_VALIDATOR = ['decide.', 'integrations.memorable.enabled'];

/** The scan cannot follow these to the words they are compared with. The first group only asks whether a value is stored; the second has its own parser for all eight words. */
const READ_BY_HAND = [
  'src/commands/engine-move.ts', // hands the words on as they are to readSetting (core/rust-next/search-settings.ts), which reads them with parseBoolKnob
  'src/commands/decide.ts', 'src/commands/init.ts', 'src/commands/upgrade.ts', 'src/core/feedback/upgrade-notice.ts',
  'src/commands/migrations/v0_12_0.ts', 'src/commands/setup-codex-default.ts', 'src/core/core-memory.ts', 'src/core/facts/rule-resolution.ts', 'src/core/memory-moment/pre-action-check.ts',
  'src/core/persistence/git-declared.ts', 'src/core/persistence/page-mutations.ts', 'src/core/repair/origin-twins-heal.ts', 'src/core/repair/slug-autoheal.ts',
];

describe('a new switch cannot be forgotten', () => {
  const reads = scanConfigReads(ROOT);
  const readKeys = (r: (typeof reads)[number]) => r.target.kind === 'keys' ? r.target.keys : [];
  const boolean = (words: readonly string[]) => words.some(w => ['true', 'false', 'yes', 'no'].includes(w));

  test('the scan follows a value through trims, names, lists and helper functions', () => {
    const wordsAt = (file: string, key: string) => reads.find(r => r.file === file && readKeys(r).includes(key))?.words ?? [];
    expect(wordsAt('src/core/wanted-links.ts', 'wanted_pages.enabled')).toEqual(['false', '0', 'no', 'off']);
    expect(wordsAt('src/core/notifier/resident.ts', 'sync.on_commit')).toEqual(['true', '1', 'yes', 'on']);
    expect(reads.filter(r => boolean(r.words)).length).toBeGreaterThan(80);
  });

  test('every on/off setting the source reads is in CONFIG_SWITCHES, so config set checks its value', () => {
    const missing = reads.flatMap(r => boolean(r.words) || r.shared ? readKeys(r).map(key => ({ r, key })) : [])
      .filter(({ key }) => !configSwitch(key) && !MARKERS.includes(key) && !NOT_ON_OFF.includes(key) && !OWN_VALIDATOR.some(p => key.startsWith(p)));
    expect(missing.map(({ r, key }) => `${r.file}:${r.line} reads ${key} as on/off: add it to CONFIG_SWITCHES in src/core/config-switches.ts`)).toEqual([]);
  });

  test('no reader knows only some of the words', () => {
    const partial = reads.filter(r => {
      const has = (words: readonly string[]) => words.filter(w => r.words.includes(w)).length;
      const complete = [0, 4].includes(has(['true', '1', 'yes', 'on'])) && [0, 4].includes(has(['false', '0', 'no', 'off']));
      if (complete || readKeys(r).some(key => MARKERS.includes(key)) || r.file === SHIPPED_MIGRATION) return false;
      const strict = readKeys(r).every(key => r.words.every(w => configSwitch(key)?.stored_on?.includes(w)));
      return r.target.kind === 'keys' ? !strict && (boolean(r.words) || readKeys(r).some(key => configSwitch(key))) : boolean(r.words);
    });
    expect(partial.map(r => `${r.file}:${r.line} getConfig(${r.expr}) knows only ${r.words.join(', ')} of ${ON_OFF_WORDS.join(', ')}: read it with readSwitch or switchWord (src/core/config-switches.ts)`)).toEqual([]);
  });

  test('a value the scan cannot follow is read with the shared parser', () => {
    const lost = reads.filter(r => !r.words.length && !r.shared && readKeys(r).some(key => configSwitch(key)) && !READ_BY_HAND.includes(r.file)
      && !/\b(switchWord|onOffWord|readSwitch|isConfigTruthy|parseBoolKnob)\(/.test(readFileSync(join(ROOT, r.file), 'utf8')));
    expect(lost.map(r => `${r.file}:${r.line} reads ${readKeys(r).join(', ')}: use readSwitch (src/core/config-switches.ts)`)).toEqual([]);
  });

  test('every on/off search knob of a mode is in CONFIG_SWITCHES', () => {
    expect((Object.keys(KNOB_CONFIG_KEY) as Array<keyof ModeBundle>).filter(k => typeof MODE_BUNDLES.balanced[k] === 'boolean').map(k => KNOB_CONFIG_KEY[k] as string).filter(k => !configSwitch(k))).toEqual([]);
  });

  test('every command the guides show with true or false sets a listed switch', () => {
    const text = execFileSync('git', ['grep', '-hoE', 'config set [a-z_A-Z.]+ (true|false)', '--', 'docs/guides', 'docs/operations', 'docs/mcp', 'skills', 'INSTALL_FOR_AGENTS.md'], { cwd: ROOT, encoding: 'utf8' });
    const keys = [...new Set(text.trim().split('\n').map(line => line.split(' ')[2]!))];
    expect(keys.length).toBeGreaterThan(40);
    const known = keys.filter(k => KNOWN_CONFIG_KEYS.includes(k) || KNOWN_CONFIG_KEY_PREFIXES.some(p => k.startsWith(p)));
    expect(known.filter(k => !configSwitch(k) && !OWN_VALIDATOR.some(p => k.startsWith(p)))).toEqual([]);
  });
});
