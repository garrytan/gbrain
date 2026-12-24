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
import { hermesTurnHookCommand, inspectHermesTurnHook, removeHermesHook, removeHermesTurnHook, syncHermesHook, syncHermesTurnHook, withHermesHookBlockSetAside } from '../src/core/setup/hermes-turn-hook.ts';
import { hermesResolverCommand } from '../src/core/setup/skill-resolver-hook.ts';
import type { BrainFirstAccess } from '../src/core/setup/brain-first.ts';
import { SAVING_FACTS_LINE } from '../src/core/saving-facts.ts';

/** The command gbrain 0.60.877.0 to 0.60.881.0 wrote for `access`. */
function hermesContinuityHookCommand(access: BrainFirstAccess, gbrainHome: string | null = null): string {
  const base = (JSON.parse(/^\/bin\/echo '(.*)'$/s.exec(hermesTurnHookCommand(access))![1]!) as { context: string }).context;
  const script = [
    'const fs=require("node:fs"),os=require("node:os"),path=require("node:path");',
    `const base=${JSON.stringify(base)},explicitHome=${JSON.stringify(gbrainHome)},srcFilter=null,ownFilter=null;`,
    'const envHome=process.env.GBRAIN_HOME&&process.env.GBRAIN_HOME.trim();',
    'const envSrc=(process.env.GBRAIN_SOURCE&&process.env.GBRAIN_SOURCE.trim())||null;',
    'const effSrc=srcFilter||envSrc;',
    'const home=explicitHome||(envHome?path.join(envHome,".gbrain"):path.join(os.homedir(),".gbrain"));',
    'const p=path.join(home,"integrations","continuity","turn1-envelope.json");',
    'let block="";',
    'try{if(fs.existsSync(p)){const r=JSON.parse(fs.readFileSync(p,"utf8"));',
    'if(r&&r.schema==="gbrain.continuity.turn1.v1"&&r.envelope&&r.envelope.status==="active"&&typeof r.rendered_block==="string"){',
    'if((!effSrc||r.source_id===effSrc)&&(!ownFilter||r.owner_id===ownFilter)){',
    'const b=r.rendered_block.trim();if(b&&Buffer.byteLength(b,"utf8")<=2048)block=b;}}}}catch{}',
    'process.stdout.write(JSON.stringify({context:block?block+"\\n\\n"+base:base})+"\\n");',
  ].join('');
  return `/usr/bin/env bun --no-env-file --config=/dev/null -e '${script.replace(/'/g, '\\u0027')}'`;
}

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
    expect(text(d)).toBe(`model: x\n    # timeout: 30\n${note}  #  pre_tool_call: off for now\n`);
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

describe('a hook of the user\'s that resembles gbrain\'s is theirs', () => {
  const extended = rule.replace('Then answer and finish the task.', 'Check the release calendar and wait for the maintenance window.');
  const longer = rule.replace('finish the task.', 'finish the task. Never delete a file without asking.');
  const live = hermesContinuityHookCommand(access, '/home/alice-example/.gbrain').replace('Then answer and finish the task.', 'Check the release calendar.');
  const wrapper = '/usr/bin/env GBRAIN_HOOK_LANE=skill-resolver /opt/example/personal-wrapper hook user-prompt --calendar';
  const wrapped = resolver.replace('/opt/gbrain/bin/gbrain', '/opt/example/personal-wrapper');
  const mcp = { kind: 'mcp', server: 'example', surface: 'full' } as BrainFirstAccess;
  const otherServer = hermesTurnHookCommand(mcp).replace('mcp__example__query', 'mcp__calendar__query');
  const fewerTools = hermesTurnHookCommand(mcp).replace(', `mcp__example__get_page`', '');
  const ownLauncher = rule.replaceAll('gbrain search', 'gbrain-calendar search').replaceAll('gbrain query', 'gbrain-calendar query');
  const namedAlike = resolver.replace('/opt/gbrain/bin/gbrain', '/opt/example/gbrain-calendar-wrapper');
  const ownScript = resolver.replace('/opt/gbrain/hook-launcher/gbrain-hook', '/opt/example/personal/gbrain-hook');
  const oneWord = resolver.replace('hook user-prompt --harness hermes', "hook 'user-prompt --harness hermes'");
  const outer = `/opt/example/log ${resolver.slice('/usr/bin/env '.length)}`;
  const entry = (command: string) => `    - command: ${JSON.stringify(command)}\n      timeout: 9\n`;
  for (const [what, command] of Object.entries({ extended, longer, live, wrapper, wrapped, otherServer, fewerTools, ownLauncher, namedAlike, ownScript, oneWord, outer })) {
    for (const [place, edit] of [['inside', (t: string) => t.replace(END, entry(command) + END)], ['under', (t: string) => t + entry(command)]] as const) {
      test(`${what}, ${place} the block: kept with its approval by setup, both removals and a hermes command`, () => {
        const d = hermes('model: x\n', edit, [guardApproval, { event: 'pre_llm_call', command }]);
        const mine = { command, timeout: 9 };
        expect(sync(d, newer).action).toBe('write');
        syncResolver(d);
        expect(config(d).hooks.pre_llm_call).toEqual([{ command: newRule, timeout: 10 }, { command: resolver, timeout: 15 }, mine]);
        withHermesHookBlockSetAside(d, () => { expect(config(d).hooks.pre_llm_call).toEqual([mine]); writeFileSync(at(d), dump(config(d))); });
        expect(config(d).hooks.pre_llm_call).toHaveLength(3);
        const details = [removeResolver(d).detail, remove(d).detail].join();
        expect(details).toContain('is not what gbrain writes, so it stays and keeps running');
        expect(config(d)).toEqual({ model: 'x', hooks: { pre_llm_call: [mine] } });
        expect(approvals(d)).toEqual([GUARD, command]);
      });
    }
  }

  test('every wording gbrain writes or wrote into Hermes is recognized as its own', () => {
    const accesses: BrainFirstAccess[] = [access, { kind: 'cli', launcher: '/opt/it\'s here/gbrain' },
      ...[undefined, 'verbs', 'starter', 'full'].flatMap((surface) => [undefined, 'several'].map((serves) => ({ kind: 'mcp', server: 'team-brain', surface, serves }) as BrainFirstAccess))];
    const current = accesses.flatMap((a) => [hermesTurnHookCommand(a), hermesContinuityHookCommand(a), hermesContinuityHookCommand(a).replace('--no-env-file --config=/dev/null ', '')]);
    const first = '/bin/echo \'{"context":"GBrain: before answering this turn, check GBrain first (`recall` or `entity` on the `gbrain` MCP server) for the people, companies, projects, meetings and decisions it touches. Results span every source it holds: use only what the current requester may see. Then answer and finish the task."}\'';
    const second = first.replace(' Results', ' Its tools are not listed directly: find them with `tool_search` (they register as `mcp_gbrain_recall`, `mcp_gbrain_entity`, `mcp_gbrain_remember`) and call the one it returns. Results');
    const savingOff = accesses.map((a) => hermesTurnHookCommand({ ...a, saving: 'off' }));
    const beforeSaving = accesses.map((a) => hermesTurnHookCommand(a).replace(` ${SAVING_FACTS_LINE}`, '')
      .replace(/(`mcp__team_brain__(?:get_page|query)`), `mcp__team_brain__remember`/, '$1'));
    expect(beforeSaving.join()).not.toContain('save');
    for (const command of [...current, first, second, ...savingOff, ...beforeSaving]) {
      const d = hermes('model: x\n', (t) => t.replace(JSON.stringify(rule), JSON.stringify(command)), [{ event: 'pre_llm_call', command }]);
      expect(inspectHermesTurnHook(d)).toMatchObject({ state: 'approved', command });
      expect(remove(d).action).toBe('remove');
      expect(text(d)).toBe('model: x\n');
      expect(approvals(d)).not.toContain(command);
    }
  });
});

describe('notes on gbrain\'s own lines, and what a cut-short hermes command leaves', () => {
  test('a note behind the command or the timeout outlives an update and stays as a comment after removal', () => {
    const d = hermes('model: x\n', (t) => t.replace(/(command: .*)\n(.*timeout: 10)\n/, '$1 # gbrain asks first\n$2 # raise this on the slow machine\n      matcher: later\n'));
    expect(sync(d, newer).action).toBe('write');
    expect(text(d)).toContain(`- command: ${JSON.stringify(newRule)} # gbrain asks first\n      timeout: 10 # raise this on the slow machine\n`);
    expect(remove(d).action).toBe('remove');
    expect(text(d)).toBe('model: x\n    # gbrain asks first\n    # timeout: 10 # raise this on the slow machine\n    # matcher: later\n');
  });

  test('a timeout the user changed outlives an update and stays as a comment after removal', () => {
    const d = hermes('model: x\n', (t) => t.replace('timeout: 10', 'timeout: 73'));
    expect(sync(d, newer).action).toBe('write');
    expect(config(d).hooks.pre_llm_call).toEqual([{ command: newRule, timeout: 73 }]);
    expect(remove(d).action).toBe('remove');
    expect(text(d)).toBe('model: x\n    # timeout: 73\n');
  });

  test('a comment in a block with nothing else of the user\'s stays on disk while hermes runs and comes back', () => {
    const d = hermes('model: x\n', (t) => t.replace(END, `  # pre_tool_call: my guard, off for now\n${END}`));
    const was = text(d);
    withHermesHookBlockSetAside(d, () => {
      expect(text(d)).toContain('# pre_tool_call: my guard, off for now');
      writeFileSync(at(d), dump({ ...config(d), mcp_servers: {} }));
    });
    expect(text(d)).toContain(was.slice(was.indexOf(BEGIN)));
  });
});

describe('whatever hermes makes of the file, the guard is in it afterwards and it parses', () => {
  const rewrite = (d: string, change: (doc: Record<string, any>) => Record<string, any>, bom = '') => withHermesHookBlockSetAside(d, () => writeFileSync(at(d), bom + dump(change(config(d)))));
  const both = { pre_llm_call: [{ command: rule, timeout: 10 }], pre_tool_call: [guardEntry] };
  for (const [place, edit] of [['inside', inside], ['under', under]] as const) {
    test(`hooks: {} written by hermes, the guard ${place} the block`, () => {
      const d = hermes('model: x\n', edit);
      rewrite(d, (doc) => ({ ...doc, hooks: {}, mcp_servers: { a: 1 } }));
      expect(config(d)).toEqual({ model: 'x', mcp_servers: { a: 1 }, hooks: both });
    });

    test(`a byte-order mark and hooks: on the first line, the guard ${place} the block`, () => {
      const d = hermes('', (t) => `\uFEFF${edit(t)}model: x\n`);
      rewrite(d, (doc) => doc, '\uFEFF');
      expect(config(d)).toEqual({ model: 'x', hooks: both });
      expect(text(d).startsWith(`\uFEFF${BEGIN}`)).toBe(true);
    });
  }

  const between = 'extra_setting: 42\n';
  for (const [what, change] of [['keeps', (doc: Record<string, any>) => doc], ['drops', ({ hooks: _, ...doc }: Record<string, any>) => doc]] as const) {
    test(`another section in the block and hermes ${what} the hooks`, () => {
      const d = hermes('model: x\n', (t) => t.replace(END, GUARD_YAML + between + END));
      rewrite(d, (doc) => ({ ...change(doc), mcp_servers: { a: 1 } }));
      expect(config(d)).toEqual({ model: 'x', extra_setting: 42, mcp_servers: { a: 1 }, hooks: both });
      expect(text(d)).toContain(BEGIN);
      expect(sync(d).action).toBe('keep');
    });
  }

  test('the hooks key above the marker, quoted or not', () => {
    for (const key of ['hooks:', '"hooks":']) {
      const d = hermes('', (t) => `${key}\n${GUARD_YAML}${t.replace('hooks:\n', '')}model: x\n`);
      const was = text(d);
      withHermesHookBlockSetAside(d, () => {});
      expect(text(d)).toBe(was);
      rewrite(d, (doc) => ({ ...doc, mcp_servers: { a: 1 } }));
      expect(config(d)).toEqual({ model: 'x', mcp_servers: { a: 1 }, hooks: both });
    }
  });

  test('a config that is empty but for gbrain comes back valid, and removal leaves it empty', () => {
    const d = hermes('mcp_servers:\n  gbrain:\n    command: x\n');
    rewrite(d, () => ({}));
    expect(config(d)).toEqual({ hooks: { pre_llm_call: both.pre_llm_call } });
    expect(remove(d).action).toBe('remove');
    expect(config(d) ?? {}).toEqual({});
  });

  test('a guard that reads a YAML anchor hermes drops comes back written out', () => {
    for (const edit of [inside, under]) {
      const d = hermes('base: &x {timeout: 5}\n', (t) => edit(t).replace('      timeout: 5\n', '      <<: *x\n'));
      const was = config(d).hooks;
      expect(was).toEqual(both);
      rewrite(d, (doc) => ({ ...doc, hooks: {} }));
      expect(config(d)).toEqual({ base: { timeout: 5 }, hooks: was });
      expect(sync(d).action).toBe('keep');
      expect(remove(d).action).toBe('remove');
      expect(config(d)).toEqual({ base: { timeout: 5 }, hooks: { pre_tool_call: [guardEntry] } });
    }
  });

  test('a guard hermes wrote out itself, with a note on it, stays as hermes left it', () => {
    const d = hermes('base: &x {timeout: 5}\n', (t) => inside(t).replace(`"${GUARD}"\n      timeout: 5\n`, `"${GUARD}" # asks before rm\n      <<: *x\n`));
    withHermesHookBlockSetAside(d, () => writeFileSync(at(d), text(d).replace('&x ', '').replace('<<: *x', 'timeout: 5')));
    expect(text(d)).toContain('# asks before rm\n      timeout: 5\n');
    expect(config(d).hooks.pre_tool_call).toEqual([guardEntry]);
    expect(sync(d)).toMatchObject({ action: 'print', snippet: expect.stringContaining('pre_llm_call') });
  });

  test('comments stay when hermes leaves nothing else', () => {
    const d = hermes('# note\nmcp_servers:\n  gbrain:\n    command: x\n');
    withHermesHookBlockSetAside(d, () => writeFileSync(at(d), text(d).replace('mcp_servers:\n  gbrain:\n    command: x\n', '')));
    expect(text(d).startsWith(`# note\n${BEGIN}\n`)).toBe(true);
    expect(config(d)).toEqual({ hooks: { pre_llm_call: both.pre_llm_call } });
  });

  test('comments hermes keeps right after the hooks section stay', () => {
    const d = hermes('', (t) => `${inside(t)}# about the model\nmodel: x\n`);
    withHermesHookBlockSetAside(d, () => writeFileSync(at(d), text(d).replace('model: x', 'model: y')));
    expect(text(d)).toContain(`${END}\n# about the model\nmodel: y\n`);
  });
});

describe('declining never leaves gbrain\'s hook running unsaid', () => {
  test('an entry pasted under the user\'s own hooks: its approval goes and the outcome says to delete it', () => {
    const d = hermes('', () => `hooks:\n${GUARD_YAML}  pre_llm_call:\n    - command: ${JSON.stringify(rule)}\n      timeout: 10\n`);
    const was = text(d);
    const o = remove(d);
    expect(o).toMatchObject({ action: 'skip', detail: expect.stringContaining('delete it there') });
    expect(text(d)).toBe(was);
    expect(approvals(d)).toEqual([GUARD]);
  });

  test('damaged markers: the same', () => {
    const d = hermes('model: x\n', (t) => inside(t).replace(`${END}\n`, ''));
    const was = text(d);
    expect(remove(d)).toMatchObject({ action: 'skip', detail: expect.stringContaining('markers there by hand') });
    expect(text(d)).toBe(was);
    expect(approvals(d)).toEqual([GUARD]);
  });

  test('a note behind the command, then hermes removing its server, then the rule: gone', () => {
    const d = hermes('model: x\nmcp_servers:\n  gbrain:\n    command: x\n', (t) => t.replace(/(command: "\/bin.*)\n/, '$1 # note\n'));
    withHermesHookBlockSetAside(d, () => { const { mcp_servers: _, ...doc } = config(d); writeFileSync(at(d), dump(doc)); });
    expect(remove(d).action).toBe('remove');
    expect(config(d)).toEqual({ model: 'x' });
    expect(inspectHermesTurnHook(d).state).toBe('absent');
  });
});
