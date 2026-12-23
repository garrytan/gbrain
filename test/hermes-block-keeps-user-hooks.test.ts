/**
 * #13784: hooks of the user's own in Hermes's config.yaml outlive gbrain's.
 *
 * YAML allows one top-level `hooks:` key and gbrain's marked block carries it,
 * so a user's guard has to go inside the block or right under its end marker.
 *
 * Protects: setup again (same or new command), a second lane, declining a lane
 * and a `hermes` command that rewrites the file each leave every hook, setting
 * and comment of the user's in place, and the file parses afterwards; where
 * gbrain cannot change its own entry alone it changes nothing and names the
 * entry; a hook the user approved stays approved.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dump, load } from 'js-yaml';
import { hermesContinuityHookCommand, hermesTurnHookCommand, inspectHermesTurnHook, removeHermesHook, removeHermesTurnHook, syncHermesHook, syncHermesTurnHook, withHermesHookBlockSetAside } from '../src/core/setup/hermes-turn-hook.ts';
import { hermesResolverCommand } from '../src/core/setup/skill-resolver-hook.ts';
import type { BrainFirstAccess } from '../src/core/setup/brain-first.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const BEGIN = '# gbrain:turn-rule:begin';
const END = '# gbrain:turn-rule:end';
const access: BrainFirstAccess = { kind: 'cli', launcher: 'gbrain' };
const newer: BrainFirstAccess = { kind: 'cli', launcher: '/opt/example/gbrain' };
const rule = hermesTurnHookCommand(access);
const newRule = hermesTurnHookCommand(newer);
const resolver = hermesResolverCommand('/opt/gbrain/bin/gbrain', undefined, '/opt/gbrain/hook-launcher/gbrain-hook');
const GUARD = '/usr/local/bin/guard';
const GUARD_YAML = `  pre_tool_call:\n    - command: "${GUARD}"\n      timeout: 5\n`;
const guardEntry = { command: GUARD, timeout: 5 };
const SECTIONS: Array<[string, string]> = [['a mapping', 'model:\n  default: example\n'], ['a list', 'toolsets:\n  - web\n']];
const guardApproval = { event: 'pre_tool_call', command: GUARD, approved_at: 'x', script_mtime_at_approval: null };

const at = (d: string) => join(d, 'config.yaml');
const text = (d: string) => readFileSync(at(d), 'utf8');
const config = (d: string) => load(text(d)) as Record<string, any>;
const approvals = (d: string) => (JSON.parse(readFileSync(join(d, 'shell-hooks-allowlist.json'), 'utf8')).approvals as Array<{ command: string }>).map((a) => a.command);
const sync = (d: string, a = access, dryRun = false) => syncHermesTurnHook({ hermesHome: d, access: a, dryRun });
const syncResolver = (d: string) => syncHermesHook({ hermesHome: d, lane: 'skill-resolver', command: resolver, dryRun: false });
const remove = (d: string, dryRun = false) => removeHermesTurnHook({ hermesHome: d, dryRun });
const removeResolver = (d: string) => removeHermesHook({ hermesHome: d, lane: 'skill-resolver', dryRun: false });

function hermes(before: string, edit: (block: string) => string = (t) => t, extra: Array<Record<string, unknown>> = [guardApproval]): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-hermes-user-hooks-'));
  roots.push(d);
  writeFileSync(at(d), before);
  writeFileSync(join(d, 'shell-hooks-allowlist.json'), JSON.stringify({ approvals: extra }));
  expect(sync(d).action).toBe('write');
  writeFileSync(at(d), edit(text(d)));
  return d;
}
const inside = (t: string) => t.replace(END, GUARD_YAML + END);
const under = (t: string) => t + GUARD_YAML;

for (const [place, edit] of [['inside the block', inside], ['under the end marker', under]] as const) {
  for (const [above, before] of SECTIONS) {
    describe(`a guard ${place}, ${above} above it`, () => {
      const section = load(before) as Record<string, unknown>;

      test('setup again with a new command changes gbrain\'s entry only', () => {
        const d = hermes(before, edit);
        const o = sync(d, newer);
        expect(o.action).toBe('write');
        expect(o.detail).toContain('your own hooks there stay as they are');
        expect(config(d)).toEqual({ ...section, hooks: { pre_llm_call: [{ command: newRule, timeout: 10 }], pre_tool_call: [guardEntry] } });
        expect(text(d)).toBe(edit(`${before}${BEGIN}\nhooks:\n  pre_llm_call:\n    - command: ${JSON.stringify(newRule)}\n      timeout: 10\n${END}\n`));
        expect(approvals(d)).toEqual([GUARD, newRule]);
      });

      test('setup again with the same command keeps the bytes', () => {
        const d = hermes(before, edit);
        const was = text(d);
        expect(sync(d).action).toBe('keep');
        expect(text(d)).toBe(was);
      });

      test('declining takes gbrain\'s entry and markers and leaves the guard under hooks:', () => {
        const d = hermes(before, edit);
        const o = remove(d);
        expect(o.action).toBe('remove');
        expect(o.detail).toContain('your own hooks there stay as they are');
        expect(text(d)).toBe(`${before}hooks:\n${GUARD_YAML}`);
        expect(config(d)).toEqual({ ...section, hooks: { pre_tool_call: [guardEntry] } });
        expect(approvals(d)).toEqual([GUARD]);
        expect(inspectHermesTurnHook(d).state).toBe('absent');
      });

      test('the resolver joins and leaves beside the guard', () => {
        const d = hermes(before, edit);
        const was = text(d);
        expect(syncResolver(d).action).toBe('write');
        expect(config(d).hooks).toEqual({ pre_llm_call: [{ command: rule, timeout: 10 }, { command: resolver, timeout: 15 }], pre_tool_call: [guardEntry] });
        expect(removeResolver(d).action).toBe('remove');
        expect(text(d)).toBe(was);
        syncResolver(d);
        expect(remove(d).action).toBe('remove');
        expect(config(d).hooks).toEqual({ pre_llm_call: [{ command: resolver, timeout: 15 }], pre_tool_call: [guardEntry] });
        expect(sync(d).action).toBe('write');
        expect(config(d).hooks.pre_llm_call).toEqual([{ command: rule, timeout: 10 }, { command: resolver, timeout: 15 }]);
      });

      test('a hermes command that rewrites the file sees the guard and gives the block back as it was', () => {
        const d = hermes(before, edit);
        const was = text(d);
        let during: Record<string, any> = {};
        withHermesHookBlockSetAside(d, () => {
          during = config(d);
          writeFileSync(at(d), dump({ ...during, mcp_servers: { example: { command: 'example' } } }));
        });
        expect(during).toEqual({ ...section, hooks: { pre_tool_call: [guardEntry] } });
        expect(text(d)).toContain(was.slice(was.indexOf(BEGIN)));
        expect(config(d)).toEqual({ ...section, mcp_servers: { example: { command: 'example' } }, hooks: { pre_llm_call: [{ command: rule, timeout: 10 }], pre_tool_call: [guardEntry] } });
        const again = text(d);
        expect(sync(d).action).toBe('keep');
        expect(text(d)).toBe(again);
      });

      test('a hermes command that loses the hooks gets them back; one that writes its own keeps its own', () => {
        const d = hermes(before, edit);
        const whole = config(d).hooks;
        withHermesHookBlockSetAside(d, () => { const { hooks: _, ...rest } = config(d); writeFileSync(at(d), dump({ ...rest, mcp_servers: {} })); });
        expect(config(d)).toEqual({ ...section, mcp_servers: {}, hooks: whole });
        const own = { pre_tool_call: [guardEntry], post_tool_call: [{ command: '/usr/bin/true' }] };
        withHermesHookBlockSetAside(d, () => writeFileSync(at(d), dump({ ...config(d), hooks: own })));
        expect(config(d)).toEqual({ ...section, mcp_servers: {}, hooks: own });
      });

      test('a hermes command that writes nothing, or fails, leaves the file as it was', () => {
        const d = hermes(before, edit);
        const was = text(d);
        withHermesHookBlockSetAside(d, () => {});
        expect(text(d)).toBe(was);
        expect(() => withHermesHookBlockSetAside(d, () => { throw new Error('hermes stopped'); })).toThrow('hermes stopped');
        expect(text(d)).toBe(was);
      });

      test('a dry run changes nothing', () => {
        const d = hermes(before, edit);
        const was = text(d);
        expect(sync(d, newer, true).action).toBe('write');
        expect(remove(d, true).action).toBe('remove');
        expect(text(d)).toBe(was);
        expect(approvals(d)).toEqual([GUARD, rule]);
      });
    });
  }
}

describe('the user\'s own pre_llm_call hook beside gbrain\'s', () => {
  const MINE = '    - command: "/usr/local/bin/own-context"\n      timeout: 7\n';
  const mine = { command: '/usr/local/bin/own-context', timeout: 7 };
  const places: Array<[string, (t: string) => string]> = [
    ['before gbrain\'s entry', (t) => t.replace('  pre_llm_call:\n', `  pre_llm_call:\n${MINE}`)],
    ['after gbrain\'s entry', (t) => t.replace(END, MINE + END)],
    ['under the end marker, still in the same list', (t) => t + MINE],
  ];
  for (const [place, edit] of places) {
    test(`${place}: kept by a new command and by declining`, () => {
      const d = hermes(SECTIONS[0]![1], edit);
      expect(sync(d, newer).action).toBe('write');
      expect(config(d).hooks.pre_llm_call).toHaveLength(2);
      expect(config(d).hooks.pre_llm_call).toContainEqual(mine);
      expect(config(d).hooks.pre_llm_call).toContainEqual({ command: newRule, timeout: 10 });
      expect(inspectHermesTurnHook(d)).toMatchObject({ state: 'approved', command: newRule });
      expect(remove(d).action).toBe('remove');
      expect(config(d)).toEqual({ model: { default: 'example' }, hooks: { pre_llm_call: [mine] } });
    });
  }

  test('a rule whose words the user changed is theirs: kept, and gbrain\'s goes beside it', () => {
    const d = hermes('', (t) => t.replace('before answering this turn', 'before you answer'));
    const changed = config(d).hooks.pre_llm_call[0].command as string;
    expect(sync(d).action).toBe('write');
    expect(config(d).hooks.pre_llm_call.map((e: any) => e.command)).toEqual([rule, changed]);
  });
});

describe('what else the user keeps in the block', () => {
  test('comments, blank lines and a changed timeout outlive a new command; declining keeps the comments', () => {
    const note = '  # my note: the guard below asks before rm\n\n';
    const d = hermes('model: x\n', (t) => t.replace('timeout: 10', 'timeout: 30').replace(END, `${note}  #  pre_tool_call: off for now\n${END}`));
    expect(sync(d, newer).action).toBe('write');
    expect(text(d)).toContain(`${note}  #  pre_tool_call: off for now\n${END}`);
    expect(config(d).hooks).toEqual({ pre_llm_call: [{ command: newRule, timeout: 30 }] });
    expect(remove(d).action).toBe('remove');
    expect(text(d)).toBe(`model: x\n${note}  #  pre_tool_call: off for now\n`);
  });

  test('another section inside the block stays, also while hermes rewrites the file', () => {
    const d = hermes('model: x\n', (t) => t.replace(END, `mcp_servers:\n  mine:\n    command: mine\n${END}`));
    withHermesHookBlockSetAside(d, () => { const c = config(d); writeFileSync(at(d), dump({ ...c, mcp_servers: { ...c.mcp_servers, example: { command: 'example' } } })); });
    expect(config(d).mcp_servers).toEqual({ mine: { command: 'mine' }, example: { command: 'example' } });
    const e = hermes('model: x\n', (t) => t.replace(END, `mcp_servers:\n  mine:\n    command: mine\n${END}`));
    expect(remove(e).action).toBe('remove');
    expect(text(e)).toBe('model: x\nmcp_servers:\n  mine:\n    command: mine\n');
  });

  test('Windows line endings and a byte-order mark stay', () => {
    const d = hermes('', (t) => `\uFEFF${inside(t)}model: x\n`.replace(/\n/g, '\r\n'));
    expect(sync(d, newer).action).toBe('write');
    expect(syncResolver(d).action).toBe('write');
    expect(text(d).startsWith(`\uFEFF${BEGIN}\r\n`)).toBe(true);
    expect(text(d).replace(/\r\n/g, '')).not.toContain('\n');
    expect(config(d).hooks.pre_tool_call).toEqual([guardEntry]);
    removeResolver(d);
    expect(remove(d).action).toBe('remove');
    expect(text(d)).toBe(`\uFEFFhooks:\n${GUARD_YAML}model: x\n`.replace(/\n/g, '\r\n'));
  });
});

describe('gbrain\'s entry when the user took it out or an earlier gbrain wrote it', () => {
  test('taken out, the guard left: put back above it', () => {
    const d = hermes('model: x\n', (t) => inside(t).replace(/  pre_llm_call:\n.*\n.*\n/, ''));
    expect(config(d).hooks).toEqual({ pre_tool_call: [guardEntry] });
    expect(sync(d).action).toBe('write');
    expect(text(d)).toBe(inside(`model: x\n${BEGIN}\nhooks:\n  pre_llm_call:\n    - command: ${JSON.stringify(rule)}\n      timeout: 10\n${END}\n`));
  });

  test('two entries of gbrain\'s become one, and neither old approval stays', () => {
    const older = hermesContinuityHookCommand(access, '/home/alice-example/.gbrain');
    const d = hermes('', (t) => inside(t).replace('  pre_tool_call', `    - command: ${JSON.stringify(older)}\n      timeout: 10\n  pre_tool_call`), [guardApproval, { event: 'pre_llm_call', command: older }]);
    expect(sync(d, newer).action).toBe('write');
    expect(config(d).hooks).toEqual({ pre_llm_call: [{ command: newRule, timeout: 10 }], pre_tool_call: [guardEntry] });
    expect(approvals(d)).toEqual([GUARD, newRule]);
  });
});

describe('where gbrain cannot change its own entry alone, it changes nothing and says what to do', () => {
  const flow = (command: string) => (t: string) => `${t.slice(0, t.indexOf('hooks:'))}hooks: {pre_llm_call: [{command: ${JSON.stringify(command)}, timeout: 10}], pre_tool_call: [{command: ${GUARD}}]}\n${END}\n`;
  function leavesAlone(d: string, was: string, withdrawn: string) {
    const off = remove(d);
    expect(off.action).toBe('skip');
    expect(off.detail).toContain('left the file as it is; delete gbrain\'s pre_llm_call entry there by hand');
    expect(text(d)).toBe(was);
    expect(approvals(d)).toEqual([GUARD]);
    expect(off.detail).toContain('approval');
    expect(approvals(d)).not.toContain(withdrawn);
    let seen = '';
    withHermesHookBlockSetAside(d, () => { seen = text(d); });
    expect(seen).toBe(was);
    expect(text(d)).toBe(was);
  }
  for (const [what, edit] of [['the hooks written in flow style', flow(rule)], ['a file that does not parse', (t: string) => `${inside(t)}model: x\nmodel: y\n`]] as const) {
    test(what, () => {
      const d = hermes('toolsets:\n  - web\n', edit);
      const was = text(d);
      const o = sync(d, newer);
      expect(o).toMatchObject({ action: 'print', snippet: expect.stringContaining(JSON.stringify(newRule)) });
      expect(o.detail).toContain('left the file as it is; delete the pre_llm_call entry gbrain wrote before');
      expect(text(d)).toBe(was);
      expect(approvals(d)).toEqual([GUARD, rule]);
      leavesAlone(d, was, rule);
    });
  }

  test('a key of the user\'s on gbrain\'s entry, under the end marker: a new command keeps it, declining leaves the file', () => {
    const d = hermes('toolsets:\n  - web\n', (t) => `${t}      async_rewake: false\n`);
    expect(sync(d, newer).action).toBe('write');
    expect(config(d).hooks.pre_llm_call).toEqual([{ command: newRule, timeout: 10, async_rewake: false }]);
    leavesAlone(d, text(d), newRule);
  });

  test('the printed entry, added by hand in the user\'s own style, is kept and approved', () => {
    const d = hermes('model: x\n', flow(newRule));
    const was = text(d);
    expect(sync(d, newer).action).toBe('keep');
    expect(text(d)).toBe(was);
    expect(approvals(d)).toContain(newRule);
  });
});
