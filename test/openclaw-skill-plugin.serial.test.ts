/**
 * GBRA-435 PR 1: gbrain setup openclaw --skill-loading resolve|shadow|off and
 * the generated gbrain-skill-resolver plugin (src/core/setup/openclaw-skill-plugin.ts,
 * openclaw-skill-plugin-code.ts), plus gbrain skills pin (skill-pins.ts).
 *
 * Protects: a failed or partial OpenClaw install never exits 0
 * (skill_resolver_plugin_not_installed, exit 3, with the commands still to
 * run); a mode flip or a pin change runs no OpenClaw command (state file
 * only, so nothing reloads); pins are validated against the catalog, never
 * render an unknown name, are never also suggested, and survive --skill-loading
 * off; the plugin under Node injects the pinned block and up to 3 suggestions
 * on live turns, nothing on shadow, internal or off turns, commits a retried
 * turn once, refuses a library writable by others, gives up on a stuck worker
 * within the deadline and logs each miss; a catalog over 200 skills (by its
 * receipt) gets the 100 ms warm deadline and a smaller one keeps 50 ms; a
 * brainless home stays brainless.
 * PR 2: a skill OpenClaw hides from the agent's model, or does not list, is
 * excluded and never suggested; a failed list or one naming none of the
 * catalog filters nothing.
 * Every skill source OpenClaw loads (extra dirs, bundled, workspace) is
 * indexed with OpenClaw's precedence, from the gateway's skills.status or the
 * CLI fallback; the state names roots, paths and the gbrain home; a read of a
 * SKILL.md path or a dispatched skills_read counts once with its source and
 * session class; workspaceOnly leads with skills_read for a skill outside the
 * workspace; doctor reads "listing off, resolver live".
 *
 * Session classes and the session-start brief live in
 * openclaw-skill-plugin-session-classes.serial.test.ts and
 * openclaw-skill-plugin-session-state.serial.test.ts (split so each file stays
 * well under the serial lane's 300 s per-file timeout). Shared fixture:
 * test/helpers/openclaw-skill-plugin-fixture.ts.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { openclawCatalogName } from '../src/core/setup/openclaw-skill-plugin.ts';
import { runOpenclawCli } from '../src/core/setup/openclaw-turn-plugin.ts';
import { OPENCLAW_ASYNC_RELOAD_PLUGIN_VERSION, OPENCLAW_LARGE_CATALOG_PLUGIN_VERSION, OPENCLAW_ROUTER_PLUGIN_VERSION, OPENCLAW_SKILL_PLUGIN_CODE_VERSION } from '../src/core/setup/openclaw-skill-plugin-code.ts';
import { SEND_GUARD_LIST, SEND_GUARD_LIST_DIGEST } from '../src/core/setup/openclaw-send-guard.ts';
import { LARGE_CATALOG_DEADLINE_MS, LARGE_CATALOG_SKILLS, WARM_DEADLINE_MS } from '../src/core/skills/resolver/limits.ts';
import { NODE, cleanupBoxes, type Box, skill, box, setup, expectExit, calls, gbrainHome, statePath, pluginDir, readState, OWNER, WITHDRAWN, CONVERSATION, drive, logLines } from './helpers/openclaw-skill-plugin-fixture.ts';

setDefaultTimeout(120_000);
afterAll(cleanupBoxes);

describe.skipIf(!NODE)('gbrain setup openclaw --skill-loading', () => {
  test('a --skill-loading re-run that changes nothing runs none of the per-turn rule plugin\'s openclaw commands', async () => {
    const b = box();
    const turnCalls = () => (existsSync(b.calls) ? readFileSync(b.calls, 'utf8').trim().split('\n').filter((l) => l.includes('gbrain-turn-rule')) : []);
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const first = turnCalls();
    expect(first.slice(0, 3).map((l) => l.split(' ').slice(0, 2).join(' '))).toEqual(['plugins install', 'plugins enable', 'config set']);
    const all = readFileSync(b.calls, 'utf8');
    const again = await setup(b, ['--skill-loading', 'resolve']);
    expectExit(again, 0);
    expect(turnCalls()).toEqual(first);
    expect(again.doc.turn_hook).toMatchObject({ action: 'keep', unchanged: true });
    expect(again.doc.turn_hook_check).toBeUndefined();
    expect(readFileSync(b.calls, 'utf8').slice(all.length).split('\n').filter((l) => l && !l.startsWith('skills list') && !l.startsWith('gateway call skills.status'))).toEqual([]);
  });

  test('loading the entry file alone, as openclaw plugins inspect --runtime does from a copy without worker.js, logs no worker crash', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const copy = join(b.root, 'capture');
    mkdirSync(copy);
    writeFileSync(join(copy, 'index.js'), readFileSync(join(pluginDir(b), 'index.js'), 'utf8'));
    const script = "import(process.argv[1]).then((m) => { m.default.register({ on() {} }); setTimeout(() => process.exit(0), 1500) });";
    const r = Bun.spawnSync([NODE!, '--input-type', 'module', '-e', script, join(copy, 'index.js')], { env: { PATH: b.env.PATH!, HOME: b.home }, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    const dir = join(gbrainHome(b), 'skill-index', 'logs');
    expect(existsSync(dir) ? logLines(b).filter((l) => l.code === 'skill_resolver_worker_crash') : []).toEqual([]);
  });

  test('a discovery load from a copy OpenClaw deletes right after register (its tool-discovery capture at gateway start) starts no worker and logs no worker crash (GST-4030)', async () => {
    const b = box();
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const crashes = () => (existsSync(join(gbrainHome(b), 'skill-index', 'logs')) ? logLines(b).filter((l) => l.code === 'skill_resolver_worker_crash') : []);
    for (const mode of ['tool-discovery', 'discovery', 'cli-metadata']) {
      const copy = join(b.root, 'capture-' + mode);
      mkdirSync(copy);
      for (const f of ['index.js', 'worker.js']) writeFileSync(join(copy, f), readFileSync(join(pluginDir(b), f), 'utf8'));
      const script = "import { rmSync } from 'node:fs'; const [entry, dir, mode] = process.argv.slice(1); import(entry).then((m) => { m.default.register({ on() {}, registrationMode: mode }); rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(0), 1500) });";
      const r = Bun.spawnSync([NODE!, '--input-type', 'module', '-e', script, join(copy, 'index.js'), copy, mode], { env: { PATH: b.env.PATH!, HOME: b.home }, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      expect([mode, crashes()]).toEqual([mode, []]);
    }
  });

  test('shadow installs once; a flip to live runs no OpenClaw command and keeps the plugin files', async () => {
    const b = box();
    const first = await setup(b, ['--skill-loading', 'shadow']);
    expectExit(first, 0);
    expect(first.resolver.error).toBeUndefined();
    expect(first.resolver.steps.map((s: any) => s.step)).toEqual(['catalog', 'library', 'state', 'plugin', 'install', 'verify', 'self-test']);
    expect(calls(b)).toEqual([
      'plugins install --link ' + pluginDir(b) + ' --force --accept-capabilities',
      'plugins enable gbrain-skill-resolver',
      'config set plugins.entries.gbrain-skill-resolver.hooks.allowConversationAccess true',
      'plugins inspect gbrain-skill-resolver --runtime --json',
    ]);
    expect(readState(b).agents.main).toMatchObject({ mode: 'shadow', catalog: 'openclaw-main', top_k: 3, min_match: 'description', live_fraction: 1, pins_route: 'system' });
    expect(readFileSync(statePath(b), 'utf8')).not.toContain('.mjs');
    const index = readFileSync(join(pluginDir(b), 'index.js'), 'utf8');
    const before = calls(b).length;
    const flip = await setup(b, ['--skill-loading', 'resolve', '--live-fraction', '0.5']);
    expectExit(flip, 0);
    expect(calls(b).length).toBe(before);
    expect(flip.resolver.steps.find((s: any) => s.step === 'install')).toMatchObject({ action: 'skip' });
    expect(readFileSync(join(pluginDir(b), 'index.js'), 'utf8')).toBe(index);
    expect(readState(b).agents.main).toMatchObject({ mode: 'live', live_fraction: 0.5 });
    expect((Bun.spawnSync(['stat', '-c', '%a', statePath(b)]).stdout.toString().trim())).toBe('600');
  });

  test('no openclaw on PATH: exit 3, skill_resolver_plugin_not_installed, the commands still to run', async () => {
    const b = box({ openclaw: false });
    const r = await setup(b, ['--skill-loading', 'resolve']);
    expectExit(r, 3);
    expect(r.resolver.error.code).toBe('skill_resolver_plugin_not_installed');
    expect(r.resolver.error.commands).toHaveLength(3);
    expect(r.resolver.error.recovery).toContain('0 of 3 commands ran');
    expect(existsSync(join(pluginDir(b), 'index.js'))).toBe(true);
    expect(existsSync(statePath(b))).toBe(true);
  });

  test('a failed openclaw step: exit 3 naming it, with only the remaining commands', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve'], { FAIL_STEP: 'plugins enable' });
    expectExit(r, 3);
    expect(r.resolver.error.code).toBe('skill_resolver_plugin_not_installed');
    expect(r.resolver.error.message).toContain('boom: plugins enable failed');
    expect(r.resolver.error.commands).toEqual(['openclaw plugins enable gbrain-skill-resolver', 'openclaw config set plugins.entries.gbrain-skill-resolver.hooks.allowConversationAccess true'].map((c) => join(b.root, 'bin') + '/' + c));
    expect(r.resolver.error.recovery).toContain('1 of 3 commands ran');
  });

  test('an openclaw call killed at its timeout says so, so the refusal names the stall', () => {
    const hung = runOpenclawCli(['sh', '-c', 'echo started; exec sleep 5'], 500); // pregate-literal: LARGE_CATALOG_SKILLS=500 CLI timeout in ms, unrelated to catalog threshold
    expect(hung).toMatchObject({ ok: false, stdout: 'started\n' });
    expect(hung.output.split('\n').at(-1)).toBe('timed out after 0.5 s');
    expect(runOpenclawCli(['sh', '-c', 'echo done'], 5_000)).toEqual({ ok: true, output: 'done', stdout: 'done\n' });
  });

  test('plugins inspect not showing it loaded: exit 3, never success', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve'], { INSPECT_BROKEN: '1' });
    expectExit(r, 3);
    expect(r.resolver.error.code).toBe('skill_resolver_plugin_not_installed');
  });

  test('lane settings come from core: a min_match only the plugin accepted refuses setup, and skills.resolver.pinned is never suggested', async () => {
    const bad = box();
    mkdirSync(gbrainHome(bad), { recursive: true });
    writeFileSync(join(gbrainHome(bad), 'config.json'), JSON.stringify({ skills: { resolver: { per_harness: { openclaw: { min_match: 'none' } } } } }));
    const refused = await setup(bad, ['--skill-loading', 'resolve']);
    expect(refused.resolver.error.code).toBe('skill_resolver_config_invalid');
    expect(refused.exitCode).not.toBe(0);
    expect(existsSync(statePath(bad))).toBe(false);
    expect(calls(bad)).toEqual([]);

    const b = box();
    mkdirSync(gbrainHome(b), { recursive: true });
    writeFileSync(join(gbrainHome(b), 'config.json'), JSON.stringify({ skills: { resolver: { pinned: ['email-triage'], per_harness: { openclaw: { top_k: 2 } } } } }));
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readState(b).agents.main).toMatchObject({ top_k: 2, min_match: 'description', exclude_ids: ['email-triage'] });
    const out = drive(b, [['turn', { text: 'deploy the service to production and triage the email inbox' }]]);
    expect(out[0].appendContext).toContain('deploy-service');
    expect(out[0].appendContext).not.toContain('email-triage');
  });

  test('skills.resolver.top_gate reaches the plugin: a gate of 100 empties the block, and a gate of 0 (the opt-out) is kept and shows a weak match the default gate hides', async () => {
    const b = box();
    mkdirSync(gbrainHome(b), { recursive: true });
    writeFileSync(join(gbrainHome(b), 'config.json'), JSON.stringify({ skills: { resolver: { per_harness: { openclaw: { top_gate: 100 } } } } }));
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readState(b).agents.main).toMatchObject({ top_gate: 100 });
    const out = drive(b, [['turn', { text: 'deploy the service to production' }]]);
    expect(out[0]?.appendContext ?? '').not.toContain('deploy-service');

    const off = box();
    mkdirSync(gbrainHome(off), { recursive: true });
    writeFileSync(join(gbrainHome(off), 'config.json'), JSON.stringify({ skills: { resolver: { top_gate: 0 } } }));
    expectExit(await setup(off, ['--skill-loading', 'resolve']), 0);
    expect(readState(off).agents.main).toMatchObject({ top_gate: 0 });
    const weak = 'what runs in production today';
    const shown = drive(off, [['turn', { text: weak }]]);
    expect(shown[0]?.appendContext ?? '').toContain('deploy-service');

    const dflt = box();
    expectExit(await setup(dflt, ['--skill-loading', 'resolve']), 0);
    expect(readState(dflt).agents.main.top_gate).toBeUndefined();
    const gated = drive(dflt, [['turn', { text: weak }]]);
    expect(gated[0]?.appendContext ?? '').not.toContain('deploy-service');
  });

  test('the setup self-test checks that a turn resolves, not that it beats a live turn\'s deadline (a slow machine still installs)', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve'], { GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS: '1' });
    expectExit(r, 0);
    expect(r.resolver.steps.map((s: { step: string }) => s.step)).toContain('self-test');
  });

  test('--dry-run writes nothing', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve', '--dry-run']);
    expectExit(r, 0);
    expect(existsSync(statePath(b))).toBe(false);
    expect(existsSync(pluginDir(b))).toBe(false);
    expect(calls(b)).toEqual([]);
  });

  test('a brainless home stays brainless', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const cfg = existsSync(join(gbrainHome(b), 'config.json')) ? JSON.parse(readFileSync(join(gbrainHome(b), 'config.json'), 'utf8')) : {};
    expect(cfg.engine).toBeUndefined();
    expect(cfg.database_url).toBeUndefined();
  });
});

describe.skipIf(!NODE)('the OpenClaw eligibility filter', () => {
  const listed = (b: Box, skills: object[]) => { const f = join(b.root, 'skills-list.json'); writeFileSync(f, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), skills })); return { SKILLS_LIST_JSON: f }; };

  test('a skill OpenClaw hides from the agent, or does not list, goes into exclude_ids and is never suggested', async () => {
    const b = box();
    const env = listed(b, [
      { name: 'deploy-service', eligible: true, disabled: false, blockedByAgentFilter: false },
      { name: 'email-triage', eligible: true, disabled: false, blockedByAgentFilter: true, modelVisible: false },
      { name: 'weather', eligible: false, modelVisible: false },
    ]);
    const r = await setup(b, ['--skill-loading', 'resolve'], env);
    expectExit(r, 0);
    expect([...readState(b).agents.main.exclude_ids].sort()).toEqual(['calendar-sync', 'email-triage']);
    expect(r.resolver.agents[0]).toMatchObject({ id: 'main', skills: 1 });
    const notes = r.resolver.notes.join('\n');
    expect(notes).toContain('hides from this agent' + "'" + 's model');
    expect(notes).toContain('email-triage');
    expect(notes).toMatch(/does not list 1 of openclaw-main's skills.*calendar-sync.*skill_resolver_host_load_cut/);
    const out = drive(b, [['turn', { text: 'deploy the service to production, triage the email inbox and sync the calendar' }]]);
    expect(out[0].appendContext).toContain('deploy-service');
    expect(out[0].appendContext).not.toContain('email-triage');
    expect(out[0].appendContext).not.toContain('calendar-sync');
  });

  test('OpenClaw writing to stderr does not turn a successful list into a failed one', async () => {
    const b = box();
    const env = { ...listed(b, [
      { name: 'deploy-service', eligible: true, modelVisible: true },
      { name: 'email-triage', eligible: true, modelVisible: false },
    ]), SKILLS_LIST_STDERR: '[openclaw] Compile cache unavailable; continuing without it.' };
    const r = await setup(b, ['--skill-loading', 'resolve'], env);
    expectExit(r, 0);
    expect([...readState(b).agents.main.exclude_ids].sort()).toEqual(['calendar-sync', 'email-triage']);
    const notes = r.resolver.notes.join('\n');
    expect(notes).not.toContain('failed, so skills OpenClaw hides');
    expect(notes).toContain('skill_resolver_host_load_cut');
  });

  test('a list naming none of the catalog' + "'" + 's skills filters nothing and says so', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve'], listed(b, [{ name: 'weather', eligible: true, modelVisible: true }]));
    expectExit(r, 0);
    expect(readState(b).agents.main.exclude_ids).toEqual([]);
    expect(r.resolver.agents[0].skills).toBe(3);
    expect(r.resolver.notes.join('\n')).toContain('lists none of openclaw-main' + "'" + 's skills for this agent, so the catalog was not filtered');
  });

  test('when OpenClaw does not answer, a refresh keeps the skills it hid last time out of suggestions and pins', async () => {
    const b = box();
    const env = listed(b, ['deploy-service', 'email-triage', 'calendar-sync'].map((name) => ({ name, eligible: true, modelVisible: name !== 'email-triage' })));
    expectExit(await setup(b, ['--skill-loading', 'resolve'], env), 0);
    expect(readState(b).agents.main.exclude_ids).toEqual(['email-triage']);
    expect((await runCli(['skills', 'pin', 'add', 'email-triage', '--catalog', 'openclaw-main'], { env: b.env })).exitCode).toBe(0);
    expect(readState(b).agents.main.pinned_ids).toEqual([]);
    const r = await setup(b, ['--skill-loading', 'resolve']);
    expectExit(r, 0);
    expect(readState(b).agents.main).toMatchObject({ exclude_ids: ['email-triage'], host_hidden: ['email-triage'], pinned_ids: [] });
    expect(r.resolver.notes.join('\n')).toContain('OpenClaw did not answer, so the 1 skill(s) it hid from this agent last time stay hidden: email-triage');
    expect((await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main'], { env: b.env })).exitCode).toBe(0);
    expect(readState(b).agents.main.pinned_ids).toEqual(['deploy-service']);
    const out = drive(b, [['turn', { text: 'triage the email inbox' }]]);
    expect(JSON.stringify(out[0] ?? {})).not.toContain('email-triage');
  });

  test('a failed list, or no openclaw on PATH, filters nothing', async () => {
    const b = box();
    const r = await setup(b, ['--skill-loading', 'resolve']);
    expectExit(r, 0);
    expect(readState(b).agents.main.exclude_ids).toEqual([]);
    expect(r.resolver.notes.join('\n')).toContain('--agent main' + String.fromCharCode(96) + ' failed, so skills OpenClaw hides from this agent were not filtered');
    const none = box({ openclaw: false });
    expectExit(await setup(none, ['--skill-loading', 'resolve']), 3);
    expect(readState(none).agents.main.exclude_ids).toEqual([]);
  });
});

describe.skipIf(!NODE)('every skill source OpenClaw loads', () => {
  const ws = (b: Box) => join(b.state, 'workspace', 'skills');
  /** An extra dir (skills.load.extraDirs) holding a new skill and an older copy of a workspace skill, and a bundled root outside both. */
  function sources(b: Box, cfg: Record<string, unknown> = {}): { extra: string; bundled: string } {
    const extra = join(b.root, 'extra'), bundled = join(b.root, 'oc-pkg', 'skills');
    skill(extra, 'invoice-maker', 'Use when you create and send a customer invoice');
    skill(extra, 'deploy-service', 'An older extra copy of the deploy skill');
    skill(bundled, 'weather-report', 'Use when you check the weather forecast');
    writeFileSync(join(b.state, 'openclaw.json'), JSON.stringify({ skills: { load: { extraDirs: [extra] } }, ...cfg }));
    return { extra, bundled };
  }
  const entry = (name: string, source: string, filePath: string) => ({ name, source, filePath, baseDir: join(filePath, '..'), eligible: true, modelVisible: true });
  function status(b: Box, skills: object[]): Record<string, string> {
    const f = join(b.root, 'status.json');
    writeFileSync(f, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), managedSkillsDir: join(b.state, 'skills'), agentId: 'main', skills }));
    return { SKILLS_STATUS_JSON: f };
  }
  const hostEntries = (b: Box, s: { extra: string; bundled: string }, deployFrom = ws(b)) => [
    entry('deploy-service', deployFrom === ws(b) ? 'openclaw-workspace' : 'openclaw-extra', join(deployFrom, 'deploy-service', 'SKILL.md')),
    ...['email-triage', 'calendar-sync'].map((n) => entry(n, 'openclaw-workspace', join(ws(b), n, 'SKILL.md'))),
    entry('invoice-maker', 'openclaw-extra', join(s.extra, 'invoice-maker', 'SKILL.md')),
    entry('weather-report', 'openclaw-bundled', join(s.bundled, 'weather-report', 'SKILL.md')),
  ];

  test("the gateway's skills.status: extra and bundled skills are indexed, OpenClaw's precedence keeps the workspace copy, and the state records roots, paths and the gbrain home", async () => {
    const b = box();
    const s = sources(b);
    const r = await setup(b, ['--skill-loading', 'resolve'], status(b, hostEntries(b, s)));
    expectExit(r, 0);
    const st = readState(b);
    expect(st.gbrain_home).toBe(gbrainHome(b));
    const a = st.agents.main;
    expect(a.skill_roots.map((x: any) => x.source)).toEqual(['openclaw-workspace', 'openclaw-bundled', 'openclaw-extra']);
    expect(a.skill_dirs).toEqual(a.skill_roots.map((x: any) => x.dir));
    expect(a.skill_files['deploy-service']).toBe(realpathSync(join(ws(b), 'deploy-service', 'SKILL.md')));
    expect(a.skill_files['invoice-maker']).toBe(realpathSync(join(s.extra, 'invoice-maker', 'SKILL.md')));
    expect(a.exclude_ids).toEqual([]);
    expect(r.resolver.agents[0]).toMatchObject({ skills: 5, sources: { 'openclaw-workspace': 3, 'openclaw-bundled': 1, 'openclaw-extra': 1 } });
    const made = readFileSync(b.calls, 'utf8');
    expect(made).toContain('gateway call skills.status --params {"agentId":"main"} --json');
    expect(made).not.toContain('skills info');
    expect(drive(b, [['turn', { text: 'create and send a customer invoice' }]])[0].appendContext).toContain('invoice-maker');
  });

  test('without a gateway: skills list, plus one skills info for a source whose folder is unknown; extraDirs need none', async () => {
    const b = box();
    const s = sources(b);
    skill(s.bundled, 'sun-dial', 'Use when you read a sundial');
    const listF = join(b.root, 'list.json');
    writeFileSync(listF, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), managedSkillsDir: join(b.state, 'skills'), skills: [
      ...['deploy-service', 'email-triage', 'calendar-sync'].map((name) => ({ name, source: 'openclaw-workspace', modelVisible: true })),
      { name: 'invoice-maker', source: 'openclaw-extra', modelVisible: true }, { name: 'weather-report', source: 'openclaw-bundled', modelVisible: true }, { name: 'sun-dial', source: 'openclaw-bundled', modelVisible: true },
    ] }));
    const info = join(b.root, 'info');
    mkdirSync(info);
    writeFileSync(join(info, 'weather-report.json'), JSON.stringify({ name: 'weather-report', source: 'openclaw-bundled', filePath: join(s.bundled, 'weather-report', 'SKILL.md') }));
    const r = await setup(b, ['--skill-loading', 'resolve'], { SKILLS_LIST_JSON: listF, SKILLS_INFO_DIR: info });
    expectExit(r, 0);
    const a = readState(b).agents.main;
    expect(a.skill_roots.map((x: any) => x.source)).toEqual(['openclaw-workspace', 'openclaw-bundled', 'openclaw-extra']);
    expect(Object.keys(a.skill_files).sort()).toEqual(['calendar-sync', 'deploy-service', 'email-triage', 'invoice-maker', 'sun-dial', 'weather-report']);
    expect(readFileSync(b.calls, 'utf8').split('\n').filter((l) => l.startsWith('skills info'))).toEqual(['skills info weather-report --json --agent main']);
  });

  test('a skill folder symlinked into the workspace (gstack-style install) is the copy OpenClaw loads, so it stays suggestible', async () => {
    const b = box();
    const s = sources(b);
    const checkout = join(b.root, 'checkout');
    skill(checkout, 'notes-sync', 'Use when you sync meeting notes to the shared drive');
    symlinkSync(join(checkout, 'notes-sync'), join(ws(b), 'notes-sync'));
    const r = await setup(b, ['--skill-loading', 'resolve'], status(b, [...hostEntries(b, s), entry('notes-sync', 'openclaw-workspace', realpathSync(join(checkout, 'notes-sync', 'SKILL.md')))]));
    expectExit(r, 0);
    const a = readState(b).agents.main;
    expect(a.exclude_ids).toEqual([]);
    expect(drive(b, [['turn', { text: 'sync meeting notes to the shared drive' }]])[0].appendContext).toContain('notes-sync');
  });

  test('a skill whose loaded copy is not the one the catalog holds is never suggested, and setup says so', async () => {
    const b = box();
    const s = sources(b);
    const r = await setup(b, ['--skill-loading', 'resolve'], status(b, hostEntries(b, s, s.extra)));
    expectExit(r, 0);
    expect(readState(b).agents.main.exclude_ids).toEqual(['deploy-service']);
    expect(r.resolver.notes.join('\n')).toContain('OpenClaw loads a different copy than openclaw-main holds');
  });

  test('a read of a catalog SKILL.md path counts as a read of that skill, a dispatched call counts once, and every line names the session class and the source', async () => {
    const b = box();
    sources(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    const path = readState(b).agents.main.skill_files['invoice-maker'];
    drive(b, [
      ['turn', { text: 'create and send a customer invoice', session: 'agent:main:r1' }],
      ['tool', { session: 'agent:main:r1', event: { toolName: 'read', params: { path }, runId: 'r1', toolCallId: 'call_1' } }],
      ['tool', { session: 'agent:main:r1', event: { toolName: 'skills_read', params: { name: 'deploy-service' }, runId: 'r1', toolCallId: 'tool_call:call_2:skills_read:1' } }],
      ['tool', { session: 'agent:main:r1', event: { toolName: 'dispatch_action', params: { id: 'skills_read', args: { name: 'deploy-service' } }, runId: 'r1', toolCallId: 'call_2' } }],
      ['tool', { session: 'agent:main:r1', event: { toolName: 'dispatch_action', params: { id: 'read', args: { path: join(b.root, 'notes.md') } }, runId: 'r1', toolCallId: 'call_3' } }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:r2', ctx: { memoryAudience: { kind: 'owner-private', agentId: 'main' } } }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:r3', ctx: { memoryAudience: { kind: 'conversation', agentId: 'main', sessionKey: 'agent:main:r3', sessionId: 's3' }, channelContext: { chat: { id: '1', type: 'supergroup' } } } }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:r4', provenance: 'inter_session' }],
      ['turn', { text: 'triage the email inbox', session: 'agent:main:r5', ctx: { trigger: 'event' } }],
    ], undefined, { DRIVE_LOG_LINES: '7' });
    const lines = logLines(b);
    expect(lines.find((l) => l.outcome === 'suggested')).toMatchObject({ suggested: ['invoice-maker'], sources: ['openclaw-extra'], session_class: 'unknown' });
    expect(lines.filter((l) => l.outcome === 'read').map((l) => [l.skill, l.tool, l.via, l.source, l.suggested, l.session_class])).toEqual([
      ['invoice-maker', 'read', 'direct', 'openclaw-extra', true, 'unknown'],
      ['deploy-service', 'skills_read', 'dispatch', 'openclaw-workspace', false, 'unknown'],
    ]);
    expect(lines.filter((l) => l.outcome !== 'read').slice(1).map((l) => l.session_class)).toEqual(['owner', 'group', 'relay', 'webhook']);
    expect(JSON.stringify(lines)).not.toContain('customer invoice');
  });

  test('an agent kept to its workspace (tools.fs.workspaceOnly) gets skills_read first for a skill outside it, and the path first for one inside', async () => {
    const b = box();
    sources(b, { tools: { fs: { workspaceOnly: true } } });
    expectExit(await setup(b, ['--skill-loading', 'resolve']), 0);
    expect(readState(b).agents.main).toMatchObject({ path_reads: 'workspace', workspace_dir: realpathSync(join(b.state, 'workspace')) });
    const out = drive(b, [['turn', { text: 'create and send a customer invoice', session: 'agent:main:w1' }], ['turn', { text: 'triage the email inbox', session: 'agent:main:w2' }]]);
    expect(out[0].appendContext).toContain('invoice-maker');
    expect(out[0].appendContext).toContain('Load: skills_read({name})');
    expect(out[1].appendContext).toContain('email-triage');
    expect(out[1].appendContext).toContain('Load: read(path); else skills_read({name})');
    expect((await runCli(['skills', 'pin', 'add', 'invoice-maker', '--catalog', 'openclaw-main'], { env: b.env })).exitCode).toBe(0);
    const pinned = readState(b).agents.main.pinned_block;
    expect(pinned).toContain('Load: skills_read({name})');
    expect(pinned).not.toContain('read(path)');
  });

  test('listing off (maxSkillsPromptChars 0) with the resolver live: doctor reads "listing off, resolver live", splits counts by session class and source, names the gbrain home, and a load cut a path read still reaches does not warn', async () => {
    const b = box();
    sources(b, { agents: { entries: { main: { skillsLimits: { maxSkillsPromptChars: 0 } } } } });
    expectExit(await setup(b, ['--skill-loading', 'resolve', '--require-owner-sender']), 0);
    const path = readState(b).agents.main.skill_files['invoice-maker'];
    drive(b, [['turn', { text: 'create and send a customer invoice', session: 'agent:main:d1' }], ['tool', { session: 'agent:main:d1', event: { toolName: 'read', params: { path }, runId: 'd1', toolCallId: 'call_1' } }]], undefined, { DRIVE_LOG_LINES: '2' });
    const listF = join(b.root, 'list.json');
    writeFileSync(listF, JSON.stringify({ workspaceDir: join(b.state, 'workspace'), skills: ['deploy-service', 'calendar-sync', 'invoice-maker'].map((name) => ({ name, modelVisible: true })) }));
    const r = await runCli(['doctor', '--only', 'skill_resolver', '--json'], { env: { ...b.env, SKILLS_LIST_JSON: listF } });
    const check = JSON.parse(r.stdout).checks.find((c: any) => c.name === 'skill_resolver');
    expect(check.status).toBe('ok');
    expect(check.message).toContain('listing off, resolver live');
    const oc = check.details.openclaw;
    expect(oc.gbrain_home).toBe(gbrainHome(b));
    expect(oc.agents[0]).toMatchObject({ id: 'main', listing: 'off', path_reads: 'any', verdict: 'listing off, resolver live', host: { cut: ['email-triage'] } });
    expect(oc.recent.by_source['openclaw-extra']).toEqual({ suggested: 1, would_suggest: 0, reads: 1, reads_of_suggested: 1 });
    expect(oc.recent.by_session_class.unknown).toMatchObject({ turns: 1, suggested: 1, reads: 1, reads_of_suggested: 1 });
    expect(oc.recent.by_audience).toEqual({ unknown: 1 });
  });

  test('when OpenClaw does not answer, a refresh keeps the skill roots it reported last time instead of dropping their skills', async () => {
    const b = box();
    const s = sources(b);
    expectExit(await setup(b, ['--skill-loading', 'resolve'], status(b, hostEntries(b, s))), 0);
    expect(readState(b).agents.main.skill_roots).toContainEqual({ dir: realpathSync(s.bundled), source: 'openclaw-bundled' });
    const r = await setup(b, ['--skill-loading', 'resolve']);
    expectExit(r, 0);
    const st = readState(b).agents.main;
    expect(st.skill_roots).toContainEqual({ dir: realpathSync(s.bundled), source: 'openclaw-bundled' });
    expect(Object.keys(st.skill_files)).toContain('weather-report');
    expect(r.resolver.notes.join('\n')).toContain('OpenClaw did not answer, so the 1 skill root(s) it reported last time (openclaw-bundled) were kept');
  });
});

describe.skipIf(!NODE)('gbrain skills pin', () => {
  test('validates against the catalog, updates the plugin state hot, and survives --skill-loading off', async () => {
    const b = box();
    await setup(b, ['--skill-loading', 'resolve']);
    const before = calls(b).length;
    const bad = await runCli(['skills', 'pin', 'add', 'not-a-skill', '--catalog', 'openclaw-main', '--json'], { env: b.env });
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stdout + bad.stderr).toContain('skill_resolver_pin_unknown');
    const long = await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main', '--line', 'x'.repeat(101)], { env: b.env });
    expect(long.exitCode).toBe(2);
    const ok = await runCli(['skills', 'pin', 'add', 'deploy-service', '--catalog', 'openclaw-main', '--line', 'Before any production deploy', '--json'], { env: b.env });
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ rendered: ['deploy-service'], openclaw_agents_updated: ['main'] });
    expect(calls(b).length).toBe(before);
    const st = readState(b).agents.main;
    expect(st.pinned_ids).toEqual(['deploy-service']);
    expect(st.pinned_block).toContain('id: "deploy-service" when: "Before any production deploy"');
    expect(st.pinned_block).toContain('skills_read({name})');
    const off = await setup(b, ['--skill-loading', 'off']);
    expectExit(off, 0);
    expect(existsSync(statePath(b))).toBe(false);
    expect(existsSync(pluginDir(b))).toBe(false);
    expect(calls(b).at(-1)).toBe('plugins uninstall gbrain-skill-resolver --force');
    const list = await runCli(['skills', 'pin', 'list', '--catalog', 'openclaw-main', '--json'], { env: b.env });
    expect(JSON.parse(list.stdout).pins).toEqual([{ name: 'deploy-service', line: 'Before any production deploy' }]);
  });
});

test('catalog names: distinct agent ids never share a catalog, and plain ids keep their plain name', () => {
  const long = 'a'.repeat(60);
  const names = ['main', 'work', 'Work', 'a-b', 'a.b', long + 'x', long + 'y'].map(openclawCatalogName);
  expect(names[0]).toBe('openclaw-main');
  expect(names[1]).toBe('openclaw-work');
  expect(new Set(names).size).toBe(names.length);
  for (const n of names) expect(n).toMatch(/^openclaw-[a-z0-9][a-z0-9_-]{0,53}$/);
});
