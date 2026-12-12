/**
 * T8 — `gbrain config set` strict unknown-key rejection + --force + Levenshtein.
 *
 * These tests probe the pure helpers (KNOWN_CONFIG_KEYS list, prefix list,
 * Levenshtein suggestion against the list). The full `runConfig` CLI
 * integration that calls `engine.setConfig` is exercised E2E in T12.
 */

import { describe, test, expect, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KNOWN_CONFIG_KEYS, KNOWN_CONFIG_KEY_PREFIXES, isConfigTruthy } from '../src/core/config.ts';
import { suggestNearest } from '../src/core/levenshtein.ts';
import { runConfig } from '../src/commands/config.ts';
import { checkSubagentCapability } from '../src/commands/doctor.ts';
import { withEnv } from './helpers/with-env.ts';
import type { BrainEngine } from '../src/core/engine.ts';

describe('KNOWN_CONFIG_KEYS', () => {
  test('contains the canonical embedding keys', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('embedding_model');
    expect(KNOWN_CONFIG_KEYS).toContain('embedding_dimensions');
    expect(KNOWN_CONFIG_KEYS).toContain('embedding_disabled');  // v0.37 D9
    expect(KNOWN_CONFIG_KEYS).toContain('auto_timeline');  // #4987 off switch
    expect(KNOWN_CONFIG_KEYS).toContain('expansion_model');
    expect(KNOWN_CONFIG_KEYS).toContain('chat_model');
    expect(KNOWN_CONFIG_KEYS).toContain('openrouter_api_key');
    expect(KNOWN_CONFIG_KEYS).toContain('provider_chat_options');
  });

  test('contains the search-mode keys (v0.32.3)', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('search.mode');
    expect(KNOWN_CONFIG_KEYS).toContain('search.cache.enabled');
  });

  // Regression: `sources.default` is read by source-resolver.ts tier 5 on
  // every unqualified call and written by `gbrain sources default <id>`, yet
  // it was absent from this list — so `gbrain config set sources.default`
  // warned "Nothing in gbrain reads this", which is false and misdirects an
  // operator away from the one knob that pins brain-level source routing.
  test('contains sources.default (read by the resolver, written by `sources default`)', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('sources.default');
  });

  // The fix registers the ONE key the resolver reads, not a `sources.` prefix:
  // a prefix would bless arbitrary unread `sources.*` keys and weaken the
  // unknown-key guard this list exists to provide.
  test('does not bless arbitrary sources.* keys', () => {
    expect(KNOWN_CONFIG_KEYS).not.toContain('sources.anything-else');
    expect(KNOWN_CONFIG_KEY_PREFIXES).not.toContain('sources.');
  });

  test('contains the models-tier keys (v0.31.12)', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('models.default');
    expect(KNOWN_CONFIG_KEYS).toContain('models.tier.subagent');
  });

  test('allows the contextual synopsis model key', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('models.contextual_synopsis');
  });

  test('contains the dream synthesize timeout keys (#1594)', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('dream.synthesize.subagent_timeout_ms');
    expect(KNOWN_CONFIG_KEYS).toContain('dream.synthesize.subagent_wait_timeout_ms');
  });

  test('registers cycle.timezone for local-day dream bucketing (#4348)', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('cycle.timezone');
  });

  test('contains the spend-control keys (v0.42.42.0, #2139) — no --force archaeology', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('spend.posture');
    expect(KNOWN_CONFIG_KEYS).toContain('sync.cost_gate_min_usd');
    expect(KNOWN_CONFIG_KEYS).toContain('sync.federated_v2');
    expect(KNOWN_CONFIG_KEYS).toContain('embed.backfill_cooldown_min');
    expect(KNOWN_CONFIG_KEYS).toContain('embed.backfill_max_usd_per_source_24h');
    expect(KNOWN_CONFIG_KEYS).toContain('embed.backfill_max_usd');
  });

  test('includes the gateway-loop toggle and provider API keys the wave wires', () => {
    // The subagent handler's error message tells users to run
    // `gbrain config set agent.use_gateway_loop true`; it must be a known key
    // or `config set` rejects the wave's own enable command without --force.
    expect(KNOWN_CONFIG_KEYS).toContain('agent.use_gateway_loop');
    expect(KNOWN_CONFIG_KEYS).toContain('openrouter_api_key');
    expect(KNOWN_CONFIG_KEYS).toContain('deepseek_api_key');
  });

  test('contains the working-tree sync toggle (untracked-gap fix)', () => {
    // The drift NOTE + stderr warning both tell users to run
    // `gbrain config set sync.include_working_tree true`; the key must be
    // known or the remedy itself is rejected without --force.
    expect(KNOWN_CONFIG_KEYS).toContain('sync.include_working_tree');
  });

  test('contains the local extract-atoms knobs', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('cycle.extract_atoms.page_discovery_budget');
    expect(KNOWN_CONFIG_KEYS).toContain('cycle.extract_atoms.max_source_chars');
  });

  test('registers only the live conversation-parser fallback key', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('conversation_parser.llm_fallback_enabled');
    expect(KNOWN_CONFIG_KEY_PREFIXES).not.toContain('conversation_parser.');
    expect(KNOWN_CONFIG_KEYS).not.toContain('conversation_parser.llm_polish_enabled');
  });

  test('contains orphan-reporting override keys', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('orphans.exclude_prefixes');
    expect(KNOWN_CONFIG_KEYS).toContain('orphans.exclude_slugs');
  });

  test('no duplicate entries', () => {
    const set = new Set(KNOWN_CONFIG_KEYS);
    expect(set.size).toBe(KNOWN_CONFIG_KEYS.length);
  });
});

describe('KNOWN_CONFIG_KEY_PREFIXES', () => {
  test('includes the well-known prefixes', () => {
    expect(KNOWN_CONFIG_KEY_PREFIXES).toContain('search.');
    expect(KNOWN_CONFIG_KEY_PREFIXES).toContain('models.');
    expect(KNOWN_CONFIG_KEY_PREFIXES).toContain('dream.');
    expect(KNOWN_CONFIG_KEY_PREFIXES).toContain('provider_chat_options.');
  });

  test('prefixes end in `.` (consistent shape)', () => {
    for (const p of KNOWN_CONFIG_KEY_PREFIXES) {
      expect(p).toMatch(/\.$/);
    }
  });
});

describe('Levenshtein suggestion against KNOWN_CONFIG_KEYS', () => {
  test('bug-reporter case: embedding.model → embedding_model', () => {
    const got = suggestNearest('embedding.model', KNOWN_CONFIG_KEYS, 3);
    expect(got).toBe('embedding_model');
  });

  test('bug-reporter case: embedding.dimensions → embedding_dimensions', () => {
    const got = suggestNearest('embedding.dimensions', KNOWN_CONFIG_KEYS, 3);
    expect(got).toBe('embedding_dimensions');
  });

  test('bug-reporter case: embedding.provider has no perfect match', () => {
    // `embedding.provider` is 6+ edits from any canonical key. Either no
    // suggestion (returns null) OR suggests a close-ish key like
    // `embedding_model`. Either outcome means the user sees a clear
    // "unknown key" message + must pick a different name.
    const got = suggestNearest('embedding.provider', KNOWN_CONFIG_KEYS, 3);
    // The exact mapping depends on Levenshtein bucket; we just verify it
    // doesn't accidentally suggest something completely unrelated.
    if (got !== null) {
      expect(got).toMatch(/^embedding/);
    }
  });

  test('typo: chat_modle → chat_model', () => {
    const got = suggestNearest('chat_modle', KNOWN_CONFIG_KEYS, 3);
    expect(got).toBe('chat_model');
  });

  test('typo: search.modes → search.mode', () => {
    const got = suggestNearest('search.modes', KNOWN_CONFIG_KEYS, 3);
    expect(got).toBe('search.mode');
  });

  test('completely-unrelated key returns null', () => {
    const got = suggestNearest('xyzzy_quux_blah_unrelated', KNOWN_CONFIG_KEYS, 3);
    expect(got).toBeNull();
  });

  test('exact match returns identity (no suggestion noise)', () => {
    const got = suggestNearest('embedding_model', KNOWN_CONFIG_KEYS, 3);
    expect(got).toBe('embedding_model');
  });
});

describe('prefix vs known-key gate logic (mirrored from runConfig)', () => {
  // Replicate the gate logic the CLI uses to validate test coverage of
  // the decision tree.
  function gate(key: string): 'known' | 'prefix' | 'unknown' {
    if (KNOWN_CONFIG_KEYS.includes(key)) return 'known';
    if (KNOWN_CONFIG_KEY_PREFIXES.some(p => key.startsWith(p))) return 'prefix';
    return 'unknown';
  }

  test('explicit known key → "known"', () => {
    expect(gate('embedding_model')).toBe('known');
  });

  test('search.foo.bar (under prefix) → "prefix"', () => {
    expect(gate('search.foo.bar')).toBe('prefix');
  });

  test('models.custom.x (under prefix) → "prefix"', () => {
    expect(gate('models.custom.x')).toBe('prefix');
  });

  test('provider_chat_options.anthropic (under prefix) → "prefix"', () => {
    expect(gate('provider_chat_options.anthropic')).toBe('prefix');
  });

  test('bug-reporter: embedding.provider → "unknown" (no prefix match)', () => {
    expect(gate('embedding.provider')).toBe('unknown');
  });

  test('bug-reporter: embedding.model → "unknown"', () => {
    expect(gate('embedding.model')).toBe('unknown');
  });

  test('bug-reporter: embedding.dimensions → "unknown"', () => {
    expect(gate('embedding.dimensions')).toBe('unknown');
  });
});

describe('#2753 — the doctor-proposed gateway-loop command is accepted by `config set`', () => {
  // Pre-fix: `gbrain doctor --full` told users to run `gbrain config set
  // agent.use_gateway_loop true`, but the key wasn't in KNOWN_CONFIG_KEYS,
  // so the exact command doctor recommended failed with "Unknown config
  // key" (or silently no-opped under --force with a false "nothing reads
  // this" warning). This test drives `checkSubagentCapability` (the doctor
  // check that emits the recommendation) end to end, extracts the literal
  // command from its message, and feeds it into the real `runConfig` CLI
  // entry point — so a future edit that lets the two drift apart again
  // fails here instead of shipping.
  const home = mkdtempSync(join(tmpdir(), 'gbrain-config-set-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(
    join(home, '.gbrain', 'config.json'),
    JSON.stringify({ engine: 'pglite', chat_model: 'openai:gpt-5' }),
  );

  function doctorStubEngine(): BrainEngine {
    // models.tier.subagent, models.default, agent.use_gateway_loop: all unset.
    return { getConfig: async () => null } as unknown as BrainEngine;
  }

  function setStubEngine(): { engine: BrainEngine; setCalls: Array<[string, string]> } {
    const setCalls: Array<[string, string]> = [];
    const engine = {
      getConfig: async () => null,
      setConfig: async (key: string, value: string) => { setCalls.push([key, value]); },
    } as unknown as BrainEngine;
    return { engine, setCalls };
  }

  /** Run `runConfig(engine, args)`, capturing console output + exit code
   *  the way `config-get-plane.test.ts` does for the `get` subcommand. */
  async function runConfigCapture(
    engine: BrainEngine,
    args: string[],
  ): Promise<{ logs: string[]; errs: string[]; exit: number | null }> {
    const logs: string[] = [];
    const errs: string[] = [];
    let exit: number | null = null;
    const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
    const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exit = code ?? 0;
      throw new Error(`EXIT:${code}`);
    }) as never);
    try {
      await runConfig(engine, args);
    } catch (e) {
      if (!(e as Error).message.startsWith('EXIT:')) throw e;
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }
    return { logs, errs, exit };
  }

  // `sources.default` is the one config key whose value the resolver
  // dereferences on every unqualified call (tier 5 → assertSourceExists).
  // Registering it in KNOWN_CONFIG_KEYS without a set-time check would make
  // `config set` a way around the validation `gbrain sources default <id>`
  // already performs, and a typo would surface later as a throw on unrelated
  // commands. These pin that `config set` refuses the same inputs.
  function sourcesEngine(registered: string[]): { engine: BrainEngine; setCalls: Array<[string, string]> } {
    const setCalls: Array<[string, string]> = [];
    const engine = {
      getConfig: async () => null,
      setConfig: async (k: string, v: string) => { setCalls.push([k, v]); },
      executeRaw: async (_sql: string, params?: unknown[]) => {
        const id = String((params ?? [])[0] ?? '');
        return registered.includes(id) ? [{ id, name: id }] : [];
      },
      // fetchSource reads every source through listSourceRecords now: the registered rows the id lookup above served.
      listSourceRecords: async () => registered.map(id => ({ id, name: id })),
    } as unknown as BrainEngine;
    return { engine, setCalls };
  }

  test('sources.default: refuses an id that is not a valid source id', async () => {
    const { engine, setCalls } = sourcesEngine(['wiki']);
    const { errs, exit } = await runConfigCapture(engine, ['set', 'sources.default', 'Not A Source']);
    expect(exit).toBe(1);
    expect(errs.join('\n')).toContain('lowercase alphanumerics');
    expect(setCalls).toEqual([]);
  });

  test('sources.default: refuses an unregistered source instead of writing it', async () => {
    const { engine, setCalls } = sourcesEngine(['wiki']);
    const { errs, exit } = await runConfigCapture(engine, ['set', 'sources.default', 'ghost']);
    expect(exit).toBe(1);
    expect(errs.join('\n')).toContain('not registered');
    expect(setCalls).toEqual([]);
  });

  test('sources.default: accepts a registered source without --force', async () => {
    const { engine, setCalls } = sourcesEngine(['wiki']);
    const { errs, exit } = await runConfigCapture(engine, ['set', 'sources.default', 'wiki']);
    expect(exit).toBeNull();
    // The false "Nothing in gbrain reads this" line is the bug this fixes.
    expect(errs.join('\n')).not.toContain('Nothing in gbrain reads this');
    expect(setCalls).toEqual([['sources.default', 'wiki']]);
  });

  test('cycle.timezone: rejects an invalid IANA timezone before writing (#4348)', async () => {
    const { engine, setCalls } = setStubEngine();
    const { errs, exit } = await runConfigCapture(
      engine,
      ['set', 'cycle.timezone', 'Mars/Olympus_Mons'],
    );

    expect(exit).toBe(1);
    expect(errs.join('\n')).toContain('valid IANA timezone');
    expect(setCalls).toEqual([]);
  });

  test('persistence.limits.*: accepted without --force and never called unread (#5470)', async () => {
    for (const key of ['persistence.limits.principal_terminal_bytes', 'persistence.limits.principal_lifetime_ids', 'persistence.receipt_retention_days']) {
      const { engine, setCalls } = setStubEngine();
      const { errs, exit } = await runConfigCapture(engine, ['set', key, '268435456']);
      expect(exit).toBeNull();
      expect(errs.join('\n')).not.toContain('Unknown config key');
      expect(errs.join('\n')).not.toContain('Nothing in gbrain reads this');
      expect(setCalls).toEqual([[key, '268435456']]);
    }
  });

  test('persistence.limits.*: rejects a value every admission would refuse (#5470)', async () => {
    const { engine, setCalls } = setStubEngine();
    const { errs, exit } = await runConfigCapture(engine, ['set', 'persistence.limits.principal_lifetime_ids', '1.5e6']);
    expect(exit).toBe(1);
    expect(errs.join('\n')).toContain('expected a nonnegative integer');
    expect(setCalls).toEqual([]);
  });

  test('cycle.timezone: accepts a valid IANA timezone (#4348)', async () => {
    const { engine, setCalls } = setStubEngine();
    const { errs, exit } = await runConfigCapture(
      engine,
      ['set', 'cycle.timezone', 'Asia/Kolkata'],
    );

    expect(exit).toBeNull();
    expect(errs.join('\n')).not.toContain('valid IANA timezone');
    expect(setCalls).toEqual([['cycle.timezone', 'Asia/Kolkata']]);
  });

  // A DB failure must not be laundered into "source is not registered" — that
  // would send an operator chasing a source-registration problem that doesn't
  // exist while the real fault (connection, permissions, SQL regression) is
  // swallowed.
  test('sources.default: a lookup failure propagates instead of reading as unregistered', async () => {
    const setCalls: Array<[string, string]> = [];
    const engine = {
      getConfig: async () => null,
      setConfig: async (k: string, v: string) => { setCalls.push([k, v]); },
      executeRaw: async () => { throw new Error('connection terminated unexpectedly'); },
      listSourceRecords: async () => { throw new Error('connection terminated unexpectedly'); },
    } as unknown as BrainEngine;
    // The real error must escape rather than be reshaped into a validation
    // message, so this rejects instead of returning an exit code.
    await expect(
      runConfigCapture(engine, ['set', 'sources.default', 'wiki']),
    ).rejects.toThrow('connection terminated unexpectedly');
    expect(setCalls).toEqual([]);
  });

  test('doctor-proposed command round-trips through `config set` without --force', async () => {
    const check = await withEnv(
      { GBRAIN_HOME: home, GBRAIN_CHAT_MODEL: undefined, ANTHROPIC_API_KEY: undefined },
      () => checkSubagentCapability(doctorStubEngine()),
    );
    expect(check.status).toBe('warn');
    expect(check.message).toContain('agent.use_gateway_loop');

    // Pull the exact backtick-quoted command out of the doctor message
    // instead of hardcoding it, so the two call sites can't silently drift.
    const match = check.message.match(/`(gbrain config set [^`]+)`/);
    expect(match).not.toBeNull();

    // Tokenize the WHOLE command and feed every argument through, rather than
    // destructuring the first two and dropping the rest. If doctor ever starts
    // recommending a trailing `--force`, that has to fail here — the entire
    // point of #2753 is that the recommended command works without it.
    const tokens = match![1].trim().split(/\s+/);
    expect(tokens.slice(0, 3)).toEqual(['gbrain', 'config', 'set']);
    expect(tokens).not.toContain('--force');
    const args = tokens.slice(1); // ['config','set',key,value,...]
    expect(args).toEqual(['config', 'set', 'agent.use_gateway_loop', 'true']);

    const { engine, setCalls } = setStubEngine();
    const { logs, errs, exit } = await runConfigCapture(engine, args.slice(1));
    expect(exit).toBeNull();
    expect(errs.join('\n')).not.toContain('Unknown config key');
    expect(errs.join('\n')).not.toContain('Nothing in gbrain reads this');
    expect(setCalls).toEqual([['agent.use_gateway_loop', 'true']]);
    expect(logs.join('\n')).toContain('Set agent.use_gateway_loop = true');
  });
});

describe('#3748 — budget.* rejection routes to the live spend controls', () => {
  function setStubEngine(): { engine: BrainEngine; setCalls: Array<[string, string]> } {
    const setCalls: Array<[string, string]> = [];
    const engine = {
      getConfig: async () => null,
      setConfig: async (key: string, value: string) => { setCalls.push([key, value]); },
    } as unknown as BrainEngine;
    return { engine, setCalls };
  }

  async function runConfigCapture(
    engine: BrainEngine,
    args: string[],
  ): Promise<{ logs: string[]; errs: string[]; exit: number | null }> {
    const logs: string[] = [];
    const errs: string[] = [];
    let exit: number | null = null;
    const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
    const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exit = code ?? 0;
      throw new Error(`EXIT:${code}`);
    }) as never);
    try {
      await runConfig(engine, args);
    } catch (e) {
      if (!(e as Error).message.startsWith('EXIT:')) throw e;
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }
    return { logs, errs, exit };
  }

  // Old release notes documented `budget.daily_cap_usd` as a hard spend wall,
  // but the key was never registered and has NO readers. The rejection must
  // name the control that actually exists (spend.posture + the spend-controls
  // guide) instead of leaving the operator to --force a cap that caps nothing.
  test('budget.daily_cap_usd is rejected AND the error names spend.posture + the guide', async () => {
    const { engine, setCalls } = setStubEngine();
    const { errs, exit } = await runConfigCapture(engine, ['set', 'budget.daily_cap_usd', '10']);
    expect(exit).toBe(1);
    const err = errs.join('\n');
    expect(err).toContain('Unknown config key "budget.daily_cap_usd"');
    expect(err).toContain('spend.posture');
    expect(err).toContain('docs/operations/spend-controls.md');
    expect(setCalls).toEqual([]);
  });

  test('--force still writes but warns that budget.* is not a spend cap', async () => {
    const { engine, setCalls } = setStubEngine();
    const { errs, exit } = await runConfigCapture(engine, ['set', 'budget.daily_cap_usd', '10', '--force']);
    expect(exit).toBeNull();
    const err = errs.join('\n');
    expect(err).toContain('Nothing in gbrain reads this');
    expect(err).toContain('NOT a spend cap');
    expect(err).toContain('spend.posture');
    expect(setCalls).toEqual([['budget.daily_cap_usd', '10']]);
  });

  test('budget.* stays unregistered — no readerless key gets blessed', () => {
    expect(KNOWN_CONFIG_KEYS.some(k => k === 'budget' || k.startsWith('budget.'))).toBe(false);
    expect(KNOWN_CONFIG_KEY_PREFIXES).not.toContain('budget.');
  });
});

describe('#2753 — doctor and the subagent worker share one truthiness set', () => {
  // The doctor accepted true/1/yes/on; the worker accepted only true/1. So
  // `gbrain config set agent.use_gateway_loop yes` produced a HEALTHY doctor
  // report and a runtime refusal of the exact job the setting enables. Both
  // now route through isConfigTruthy, so this asserts the shared contract.
  test('accepts the documented on-values, case- and whitespace-insensitively', () => {
    for (const v of ['true', '1', 'yes', 'on', 'TRUE', 'Yes', 'ON', ' true ', '\tyes\n']) {
      expect(isConfigTruthy(v)).toBe(true);
    }
  });

  test('fails closed on unset, non-string, and anything else', () => {
    for (const v of [null, undefined, '', '   ', 'false', '0', 'no', 'off', 'maybe', 1, true, {}]) {
      expect(isConfigTruthy(v)).toBe(false);
    }
  });
});

describe('#6231 facts.page_write_notability_filter', () => {
  async function setCapture(value: string) {
    const setCalls: Array<[string, string]> = [];
    const engine = { getConfig: async () => null, setConfig: async (key: string, v: string) => { setCalls.push([key, v]); } } as unknown as BrainEngine;
    const errs: string[] = [];
    let exit: number | null = null;
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    const outSpy = spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { errs.push(String(chunk)); return true; }) as never);
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => { exit = code ?? 0; throw new Error(`EXIT:${code}`); }) as never);
    try { await runConfig(engine, ['set', 'facts.page_write_notability_filter', value]); }
    catch (e) { if (!(e as Error).message.startsWith('EXIT:')) throw e; }
    finally { logSpy.mockRestore(); errSpy.mockRestore(); outSpy.mockRestore(); stderrSpy.mockRestore(); exitSpy.mockRestore(); }
    return { setCalls, errs: errs.join('\n'), exit };
  }

  test('the key is registered', () => { expect(KNOWN_CONFIG_KEYS).toContain('facts.page_write_notability_filter'); });

  test.each(['all', 'medium-and-up', 'high-only'])('%p is written as given', async (value) => {
    const { setCalls, exit } = await setCapture(value);
    expect(exit).toBeNull();
    expect(setCalls).toEqual([['facts.page_write_notability_filter', value]]);
  });

  test.each(['low', 'medium'])('%p is refused and nothing is written', async (value) => {
    const { setCalls, errs, exit } = await setCapture(value);
    expect(exit).not.toBeNull();
    expect(exit).not.toBe(0);
    expect(errs).toContain('facts.page_write_notability_filter must be one of all, high-only, medium-and-up');
    expect(setCalls).toEqual([]);
  });
});

describe('GST-4915 default-on config validation, unset warnings, and legacy brain_first.policy_line unset', () => {
  async function runCapture(args: string[], opts: { unsetCount?: number } = {}) {
    const setCalls: Array<[string, string]> = [];
    const unsetCalls: string[] = [];
    const engine = {
      getConfig: async () => null,
      setConfig: async (key: string, v: string) => { setCalls.push([key, v]); },
      unsetConfig: async (key: string) => { unsetCalls.push(key); return opts.unsetCount ?? 1; },
      executeRaw: async () => [],
    } as unknown as BrainEngine;
    const logs: string[] = [];
    const errs: string[] = [];
    let exit: number | null = null;
    const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
    const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    const outSpy = spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { errs.push(String(chunk)); return true; }) as never);
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => { exit = code ?? 0; throw new Error(`EXIT:${code}`); }) as never);
    try { await runConfig(engine, args); }
    catch (e) { if (!(e as Error).message.startsWith('EXIT:')) throw e; }
    finally { logSpy.mockRestore(); errSpy.mockRestore(); outSpy.mockRestore(); stderrSpy.mockRestore(); exitSpy.mockRestore(); }
    return { setCalls, unsetCalls, logs: logs.join('\n'), errs: errs.join('\n'), exit: exit as number | null };
  }

  test('google_contacts.identity_links refuses typos and accepts on/off/true/false/1/0', async () => {
    for (const bad of ['disabled', 'no', 'none', 'of']) {
      const r = await runCapture(['set', 'google_contacts.identity_links', bad]);
      expect(r.exit).toBe(1);
      expect(r.errs).toContain('google_contacts.identity_links must be on or off');
      expect(r.setCalls).toEqual([]);
    }
    const ok = await runCapture(['set', 'google_contacts.identity_links', 'off']);
    expect(ok.exit).toBeNull();
    expect(ok.setCalls).toEqual([['google_contacts.identity_links', 'off']]);
  });

  test('config unset warns that cycle.purge.mcp_request_log_retention_days and google_contacts.identity_links default to on', async () => {
    const ret = await runCapture(['unset', 'cycle.purge.mcp_request_log_retention_days']);
    expect(ret.exit).toBeNull();
    expect(ret.logs).toContain('default, which is 90 days');
    expect(ret.logs).toContain('gbrain config set cycle.purge.mcp_request_log_retention_days off');

    const links = await runCapture(['unset', 'google_contacts.identity_links']);
    expect(links.exit).toBeNull();
    expect(links.logs).toContain('default, which is ON');
    expect(links.logs).toContain('gbrain config set google_contacts.identity_links off');
  });

  test('config unset --pattern warns when unsetting default-on retention or contacts keys', async () => {
    const engine = {
      getConfig: async () => null,
      listConfigKeys: async (prefix: string) => prefix === 'cycle.purge.'
        ? ['cycle.purge.mcp_request_log_retention_days']
        : ['google_contacts.identity_links'],
      unsetConfig: async () => 1,
      executeRaw: async () => [],
    } as unknown as BrainEngine;
    const capturePattern = async (prefix: string) => {
      const logs: string[] = [];
      const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
      try { await runConfig(engine, ['unset', '--pattern', prefix]); } finally { logSpy.mockRestore(); }
      return logs.join('\n');
    };
    const retOut = await capturePattern('cycle.purge.');
    expect(retOut).toContain('default, which is 90 days');
    const linksOut = await capturePattern('google_contacts.');
    expect(linksOut).toContain('default, which is ON');
  });

  test('config unset brain_first.policy_line removes a legacy file-plane entry and tolerates primitive brain_first values', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-legacy-policy-line-'));
    try {
      mkdirSync(join(dir, '.gbrain'), { recursive: true });
      const cfgPath = join(dir, '.gbrain', 'config.json');
      writeFileSync(cfgPath, JSON.stringify({ engine: 'pglite', brain_first: { policy_line: 'on' } }));
      await withEnv({ HOME: dir, GBRAIN_HOME: dir }, async () => {
        const res = await runCapture(['unset', 'brain_first.policy_line'], { unsetCount: 0 });
        expect(res.exit).toBeNull();
        expect(res.logs).toContain('Unset brain_first.policy_line (file plane)');
      });
      const after = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      expect(after.brain_first).toBeUndefined();

      writeFileSync(cfgPath, JSON.stringify({ engine: 'pglite', brain_first: 'legacy-primitive' }));
      await withEnv({ HOME: dir, GBRAIN_HOME: dir }, async () => {
        const res = await runCapture(['unset', 'brain_first.policy_line'], { unsetCount: 0 });
        expect(res.exit).toBe(1);
        expect(res.errs).toContain('Config key not found: brain_first.policy_line');
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
