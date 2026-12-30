/**
 * Codex MCP subtables beneath [mcp_servers.<name>]:
 * - [mcp_servers.<name>.tools.<tool>] (e.g. approval_mode = "prompt" written by GSkills / Codex tool policy)
 * - [mcp_servers.<name>.env] (e.g. user/setup env overrides, or GBRAIN_HOME in a subtable)
 *
 * `gbrain setup codex` tolerates and preserves these valid subtables verbatim across idempotent re-runs,
 * updates, plain-serve adoption, fresh installs, and --remove, while still refusing genuine foreign
 * ownership conflicts on [mcp_servers.<name>] itself (different binary, args, URL, or managed routing env).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyCodexSetup,
  inspectCodexSetup,
  readCodexSetupReceipt,
  removeCodexSetup,
  type CodexSetupPlan,
} from '../src/core/setup/codex.ts';
import type { SetupConsent } from '../src/core/setup/claude-code.ts';
import {
  type Box,
  codexDir,
  codexReceipt,
  codexToml,
  createSetupFixture,
  launcher,
  readJson,
  setup,
  toml,
  TIED_ENV,
} from './helpers/setup-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const { box, cleanup } = createSetupFixture();
afterAll(cleanup);
const DEFAULT_HOME = { GBRAIN_HOME: undefined };

const DEFAULT_CONSENT: SetupConsent = {
  wiring_scope: { value: { scope: 'user', hooks: 'read-context' }, source: 'default' },
  capture: { value: 'declined', source: 'default' },
  providers: { value: 'declined', source: 'default' },
};

function makePlan(b: Box, overrides: Partial<CodexSetupPlan> = {}): CodexSetupPlan {
  const hasExplicitHome = 'gbrainHomeEnv' in overrides;
  return {
    name: 'gbrain',
    launcher: b.bin,
    brainHome: join(b.gbrainHome, '.gbrain'),
    ...(hasExplicitHome ? {} : { gbrainHomeEnv: b.gbrainHome }),
    sourceId: null,
    surface: 'full',
    advertise: null,
    surfaceOrigin: 'default',
    events: ['SessionStart', 'UserPromptSubmit'],
    ...overrides,
  };
}

function inBox<T>(b: Box, fn: () => T | Promise<T>, extraEnv: Record<string, string | undefined> = {}): Promise<T> {
  return withEnv(
    {
      HOME: b.home,
      CODEX_HOME: codexDir(b),
      GBRAIN_HOME: b.gbrainHome,
      GBRAIN_SOURCE: undefined,
      GBRAIN_SURFACE: undefined,
      ...extraEnv,
    },
    fn,
  );
}

describe('gbrain setup codex (CLI end-to-end): preserves [mcp_servers.<name>.tools.*] and [mcp_servers.<name>.env] subtables', () => {
  test('fresh install with tools subtable, idempotent re-run with env+tools, surface/source update, and --remove preserve then clean remove', async () => {
    const b = box();
    mkdirSync(codexDir(b), { recursive: true });
    const guardBlock = [
      '# gskills guard',
      '[mcp_servers.gbrain.tools.put_page]',
      'approval_mode = "prompt"',
      '',
      '[mcp_servers.gbrain.tools.delete_page]',
      'approval_mode = "prompt"',
      'enabled = true',
      '',
    ].join('\n');
    writeFileSync(codexToml(b), guardBlock);

    const installed = await setup(b, ['codex', '--json']);
    expect(installed.exitCode, installed.stdout + installed.stderr).toBe(0);
    expect(installed.doc.code).toBeUndefined();
    expect(toml(b).mcp_servers.gbrain.command).toBe(launcher(b));
    expect(toml(b).mcp_servers.gbrain.tools).toEqual({
      put_page: { approval_mode: 'prompt' },
      delete_page: { approval_mode: 'prompt', enabled: true },
    });

    // Replace inline env = { GBRAIN_HOME = ... } with [mcp_servers.gbrain.env] subtable + user override alongside tools policy.
    const raw = readFileSync(codexToml(b), 'utf8').replace(/^env = .*\n/m, '');
    const combined = [
      raw.trimEnd(),
      '',
      '# user env block',
      '[mcp_servers.gbrain.env]',
      `GBRAIN_HOME = ${JSON.stringify(b.gbrainHome)}`,
      `GBRAIN_BRAIN_ID = "${TIED_ENV.GBRAIN_BRAIN_ID}"`,
      'USER_CUSTOM_FLAG = "keep-me"',
      '',
    ].join('\n');
    writeFileSync(codexToml(b), combined);

    const again = await setup(b, ['codex', '--json']);
    expect(again.exitCode, again.stdout + again.stderr).toBe(0);
    expect(again.doc.code).toBeUndefined();
    expect(again.doc.steps.find((s: any) => s.step === 'mcp').action).toBe('keep');
    expect(readFileSync(codexToml(b), 'utf8')).toBe(combined);

    // Updating --surface and --source rewrites [mcp_servers.gbrain] while preserving both subtables verbatim.
    const updated = await setup(b, ['codex', '--surface', 'verbs', '--source', 'default', '--json']);
    expect(updated.exitCode, updated.stdout + updated.stderr).toBe(0);
    const afterUpdate = readFileSync(codexToml(b), 'utf8');
    expect(afterUpdate).toContain('# user env block\n[mcp_servers.gbrain.env]');
    expect(afterUpdate).toContain('USER_CUSTOM_FLAG = "keep-me"');
    expect(afterUpdate).toContain('# gskills guard\n[mcp_servers.gbrain.tools.put_page]\napproval_mode = "prompt"');
    expect(toml(b).mcp_servers.gbrain.args).toContain('verbs');
    expect(toml(b).mcp_servers.gbrain.env).toEqual({
      GBRAIN_HOME: b.gbrainHome,
      GBRAIN_SOURCE: 'default',
      ...TIED_ENV,
      USER_CUSTOM_FLAG: 'keep-me',
    });
    expect(toml(b).mcp_servers.gbrain.tools).toEqual({
      put_page: { approval_mode: 'prompt' },
      delete_page: { approval_mode: 'prompt', enabled: true },
    });

    // --remove preserves the functioning server rather than leaving transport-less subtables, and names the user key.
    const firstRemove = await setup(b, ['codex', '--remove', '--json']);
    expect(firstRemove.exitCode, firstRemove.stdout + firstRemove.stderr).toBe(0);
    expect(firstRemove.doc.preserved).toContainEqual({ kind: 'mcp', reason: 'conflict' });
    const mcpStep = firstRemove.doc.steps.find((s: any) => s.step === 'mcp');
    expect(mcpStep.detail).toContain('USER_CUSTOM_FLAG');
    expect(mcpStep.detail).toContain('GBRAIN_HOME');
    expect(readJson(codexReceipt(b)).status).toBe('installed');
    expect(toml(b).mcp_servers.gbrain.command).toBe(launcher(b));

    // Removing user key + tools subtable lets --remove drop the server, managed-only env subtable, and receipt cleanly.
    const cleanedCfg = readFileSync(codexToml(b), 'utf8')
      .replace(guardBlock, '')
      .replace(/^# user env block\n/m, '')
      .replace(/^USER_CUSTOM_FLAG = .*\n/m, '');
    writeFileSync(codexToml(b), cleanedCfg);
    const secondRemove = await setup(b, ['codex', '--remove', '--json']);
    expect(secondRemove.exitCode, secondRemove.stdout + secondRemove.stderr).toBe(0);
    expect(secondRemove.doc.preserved).toEqual([]);
    expect(toml(b).mcp_servers?.gbrain).toBeUndefined();
    expect(existsSync(codexReceipt(b))).toBe(false);
  }, 90_000);

  test('adopts plain serve with [mcp_servers.gbrain.env] (GBRA-950) and refuses genuine foreign conflicts via CLI error codes', async () => {
    const b = box();
    mkdirSync(codexDir(b), { recursive: true });
    writeFileSync(codexToml(b), [
      '[mcp_servers.gbrain]',
      `command = ${JSON.stringify(b.bin)}`,
      'args = ["serve"]',
      '',
      '[mcp_servers.gbrain.env]',
      `GBRAIN_HOME = ${JSON.stringify(b.gbrainHome)}`,
      '',
    ].join('\n'));

    const adopted = await setup(b, ['codex', '--json']);
    expect(adopted.exitCode, adopted.stdout + adopted.stderr).toBe(0);
    expect(adopted.doc.code).toBeUndefined();
    expect(toml(b).mcp_servers.gbrain.command).toBe(launcher(b));
    expect(toml(b).mcp_servers.gbrain.env).toEqual({ GBRAIN_HOME: b.gbrainHome });
    expect(readJson(codexReceipt(b)).mcp_adopted).toBe(true);
    expect(readFileSync(codexToml(b), 'utf8')).toContain('[mcp_servers.gbrain.env]');

    // Adding a foreign routing key (GBRAIN_DATABASE_URL) in [mcp_servers.gbrain.env] refuses with setup_owner_conflict.
    const withDbUrl = readFileSync(codexToml(b), 'utf8').replace(
      '[mcp_servers.gbrain.env]\n',
      '[mcp_servers.gbrain.env]\nGBRAIN_DATABASE_URL = "postgres://example.invalid/other"\n',
    );
    writeFileSync(codexToml(b), withDbUrl);
    const rDbUrl = await setup(b, ['codex', '--json']);
    expect(rDbUrl.exitCode).toBe(1);
    expect(rDbUrl.doc).toMatchObject({ code: 'setup_owner_conflict', reason: 'unowned_entry' });
    expect(readFileSync(codexToml(b), 'utf8')).toBe(withDbUrl);

    // Pre-init refusals: foreign binary, foreign remote URL, and dotted-key tables fail before init with coded errors.
    const toolsTail = '\n# gskills guard\n[mcp_servers.gbrain.tools.put_page]\napproval_mode = "prompt"\n';
    const envTail = '\n[mcp_servers.gbrain.env]\nUSER_CUSTOM_FLAG = "1"\n';

    const foreignBin = box();
    mkdirSync(codexDir(foreignBin), { recursive: true });
    const foreignBinCfg = `[mcp_servers.gbrain]\ncommand = "/opt/other/gbrain"\nargs = ["serve"]\n${envTail}${toolsTail}`;
    writeFileSync(codexToml(foreignBin), foreignBinCfg);
    const rBin = await setup(foreignBin, ['codex', '--json'], DEFAULT_HOME);
    expect(rBin.exitCode).toBe(1);
    expect(rBin.doc).toMatchObject({ code: 'setup_owner_conflict', reason: 'unowned_entry' });
    expect(readFileSync(codexToml(foreignBin), 'utf8')).toBe(foreignBinCfg);

    const remoteBox = box();
    mkdirSync(codexDir(remoteBox), { recursive: true });
    const remoteCfg = `[mcp_servers.gbrain]\nurl = "https://brain.example.test/mcp"\nhttp_headers = { Authorization = "Bearer x" }\n${toolsTail}`;
    writeFileSync(codexToml(remoteBox), remoteCfg);
    const rRemote = await setup(remoteBox, ['codex', '--json']);
    expect(rRemote.exitCode).toBe(1);
    expect(rRemote.doc.code).toBe('setup_hosted_connection');
    expect(readFileSync(codexToml(remoteBox), 'utf8')).toBe(remoteCfg);

    const dotted = box();
    mkdirSync(codexDir(dotted), { recursive: true });
    const dottedCfg = `mcp_servers.gbrain.command = ${JSON.stringify(dotted.bin)}\nmcp_servers.gbrain.args = ["serve"]\n`;
    writeFileSync(codexToml(dotted), dottedCfg);
    const rDotted = await setup(dotted, ['codex', '--json'], DEFAULT_HOME);
    expect(rDotted.exitCode).toBe(1);
    expect(rDotted.doc).toMatchObject({ code: 'setup_owner_conflict', reason: 'unowned_entry' });
    expect(readFileSync(codexToml(dotted), 'utf8')).toBe(dottedCfg);
    expect(existsSync(codexReceipt(dotted))).toBe(false);

    const dottedSub = box();
    mkdirSync(codexDir(dottedSub), { recursive: true });
    const dottedSubCfg = 'mcp_servers.gbrain.tools.search.approval_mode = "prompt"\n';
    writeFileSync(codexToml(dottedSub), dottedSubCfg);
    const rDottedSub = await setup(dottedSub, ['codex', '--json'], DEFAULT_HOME);
    expect(rDottedSub.exitCode).toBe(1);
    expect(rDottedSub.doc).toMatchObject({ code: 'setup_owner_conflict', reason: 'unowned_entry' });
    expect(readFileSync(codexToml(dottedSub), 'utf8')).toBe(dottedSubCfg);
    expect(existsSync(codexReceipt(dottedSub))).toBe(false);
  }, 90_000);
});

describe('inspectCodexSetup / applyCodexSetup / removeCodexSetup: subtable matrix and edge cases', () => {
  test('idempotent re-run preserves [mcp_servers.gbrain.tools.*] and [mcp_servers.gbrain.env] verbatim (default home + explicit home)', async () => {
    // Default home + user env overrides
    const bDefault = box();
    await inBox(bDefault, async () => {
      const plan = makePlan(bDefault, { gbrainHomeEnv: undefined });
      await applyCodexSetup(plan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      const envBlock = [
        '',
        '# user env overrides',
        '[mcp_servers.gbrain.env]',
        'CUSTOM_DEBUG = "1"',
        'NO_COLOR = "true"',
        '',
      ].join('\n');
      const withEnv = readFileSync(codexToml(bDefault), 'utf8') + envBlock;
      writeFileSync(codexToml(bDefault), withEnv);

      expect(inspectCodexSetup(plan).mcp.state).toBe('current');
      const again = await applyCodexSetup(plan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      expect(again.changed).toBe(false);
      expect(again.steps.find((s) => s.step === 'mcp')?.action).toBe('keep');
      expect(readFileSync(codexToml(bDefault), 'utf8')).toBe(withEnv);
      expect(toml(bDefault).mcp_servers.gbrain.env).toEqual({ CUSTOM_DEBUG: '1', NO_COLOR: 'true' });
    }, DEFAULT_HOME);

    // Explicit home + both tools and env subtables
    const bExplicit = box();
    await inBox(bExplicit, async () => {
      const plan = makePlan(bExplicit);
      await applyCodexSetup(plan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      const raw = readFileSync(codexToml(bExplicit), 'utf8').replace(/^env = .*\n/m, '');
      const combined = [
        raw.trimEnd(),
        '',
        '[mcp_servers.gbrain.env]',
        `GBRAIN_HOME = ${JSON.stringify(bExplicit.gbrainHome)}`,
        'USER_CUSTOM_FLAG = "keep-me"',
        '',
        '# gskills guard',
        '[mcp_servers.gbrain.tools.put_page]',
        'approval_mode = "prompt"',
        '',
      ].join('\n');
      writeFileSync(codexToml(bExplicit), combined);

      expect(inspectCodexSetup(plan).mcp.state).toBe('current');
      const again = await applyCodexSetup(plan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      expect(again.changed).toBe(false);
      expect(again.steps.find((s) => s.step === 'mcp')?.action).toBe('keep');
      expect(readFileSync(codexToml(bExplicit), 'utf8')).toBe(combined);
    });
  });

  test('updating --surface and --source in stages preserves comments and both subtables and settles to keep', async () => {
    const b = box();
    await inBox(b, async () => {
      const basePlan = makePlan(b);
      await applyCodexSetup(basePlan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      const raw = readFileSync(codexToml(b), 'utf8').replace(/^env = .*\n/m, '');
      const combined = [
        raw.trimEnd(),
        '',
        '# user env block',
        '[mcp_servers.gbrain.env]',
        `GBRAIN_HOME = ${JSON.stringify(b.gbrainHome)}`,
        'USER_CUSTOM_FLAG = "keep-me"',
        '',
        '# gskills guard',
        '[mcp_servers.gbrain.tools.put_page]',
        'approval_mode = "prompt"',
        '',
      ].join('\n');
      writeFileSync(codexToml(b), combined);

      const verbsPlan = makePlan(b, { surface: 'verbs', surfaceOrigin: 'explicit' });
      expect(inspectCodexSetup(verbsPlan).mcp.state).toBe('owned');
      await applyCodexSetup(verbsPlan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      const afterSurface = readFileSync(codexToml(b), 'utf8');
      expect(afterSurface).toContain('# user env block\n[mcp_servers.gbrain.env]');
      expect(afterSurface).toContain('USER_CUSTOM_FLAG = "keep-me"');
      expect(afterSurface).toContain('# gskills guard\n[mcp_servers.gbrain.tools.put_page]\napproval_mode = "prompt"');
      expect(toml(b).mcp_servers.gbrain.args).toContain('verbs');
      expect(toml(b).mcp_servers.gbrain.env).toEqual({ GBRAIN_HOME: b.gbrainHome, USER_CUSTOM_FLAG: 'keep-me' });
      expect(toml(b).mcp_servers.gbrain.tools).toEqual({ put_page: { approval_mode: 'prompt' } });

      const sourcedPlan = makePlan(b, { surface: 'verbs', surfaceOrigin: 'explicit', sourceId: 'default' });
      expect(inspectCodexSetup(sourcedPlan).mcp.state).toBe('owned');
      await applyCodexSetup(sourcedPlan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      expect(toml(b).mcp_servers.gbrain.env).toEqual({
        GBRAIN_HOME: b.gbrainHome,
        GBRAIN_SOURCE: 'default',
        USER_CUSTOM_FLAG: 'keep-me',
      });
      expect(toml(b).mcp_servers.gbrain.tools).toEqual({ put_page: { approval_mode: 'prompt' } });

      const idempotent = await applyCodexSetup(sourcedPlan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      expect(idempotent.changed).toBe(false);
      expect(idempotent.steps.find((s) => s.step === 'mcp')?.action).toBe('keep');
    });
  });

  test('quoted/spaced [ mcp_servers."gbrain".env ] + single-quoted key: --remove preserves, re-setup updates, and managed-only drops cleanly', async () => {
    const b = box();
    await inBox(b, async () => {
      const basePlan = makePlan(b);
      await applyCodexSetup(basePlan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      const withoutInlineEnv = readFileSync(codexToml(b), 'utf8').replace(/^env = .*\n/m, '');
      writeFileSync(
        codexToml(b),
        `${withoutInlineEnv}\n# user env overrides\n[ mcp_servers."gbrain".env ]\n'GBRAIN_HOME' = ${JSON.stringify(b.gbrainHome)}\nUSER_FLAG = "keep"\n`,
      );

      const sourcedPlan = makePlan(b, { sourceId: 'default' });
      await applyCodexSetup(sourcedPlan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      expect(toml(b).mcp_servers.gbrain.env).toEqual({
        GBRAIN_HOME: b.gbrainHome,
        GBRAIN_SOURCE: 'default',
        USER_FLAG: 'keep',
      });

      const receipt1 = readCodexSetupReceipt(codexReceipt(b)).setup!;
      const kept = await removeCodexSetup(receipt1, codexReceipt(b), { dryRun: false });
      expect(kept.preserved).toContainEqual({ kind: 'mcp', reason: 'conflict' });
      expect(toml(b).mcp_servers.gbrain.env).toEqual({
        GBRAIN_HOME: b.gbrainHome,
        GBRAIN_SOURCE: 'default',
        USER_FLAG: 'keep',
      });
      expect(readJson(codexReceipt(b)).status).toBe('installed');

      // Re-running setup still recognizes ownership and updates --surface while preserving GBRAIN_SOURCE and USER_FLAG.
      const verbsPlan = makePlan(b, { surface: 'verbs', surfaceOrigin: 'explicit', sourceId: 'default' });
      expect(inspectCodexSetup(verbsPlan).mcp.state).toBe('owned');
      await applyCodexSetup(verbsPlan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      expect(toml(b).mcp_servers.gbrain.args).toContain('verbs');
      expect(toml(b).mcp_servers.gbrain.env).toEqual({
        GBRAIN_HOME: b.gbrainHome,
        GBRAIN_SOURCE: 'default',
        USER_FLAG: 'keep',
      });

      // Dropping USER_FLAG leaves managed-only .env -> --remove drops server, env subtable, and receipt cleanly.
      writeFileSync(
        codexToml(b),
        readFileSync(codexToml(b), 'utf8').replace(/^# user env overrides\n/m, '').replace(/^USER_FLAG = .*\n/m, ''),
      );
      const receipt2 = readCodexSetupReceipt(codexReceipt(b)).setup!;
      const removedClean = await removeCodexSetup(receipt2, codexReceipt(b), { dryRun: false });
      expect(removedClean.preserved).toEqual([]);
      expect(toml(b).mcp_servers?.gbrain).toBeUndefined();
      expect(existsSync(codexReceipt(b))).toBe(false);
    });
  });

  test('refuses different GBRAIN_HOME, GBRAIN_DATABASE_URL, HOME, and USERPROFILE overrides in [mcp_servers.gbrain.env]', async () => {
    // Different GBRAIN_HOME
    const otherHome = box();
    await inBox(otherHome, async () => {
      const plan = makePlan(otherHome);
      await applyCodexSetup(plan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      const swapped = readFileSync(codexToml(otherHome), 'utf8').replace(/^env = .*\n/m, '')
        + '\n[mcp_servers.gbrain.env]\nGBRAIN_HOME = "/opt/example/other-brain"\n';
      writeFileSync(codexToml(otherHome), swapped);
      expect(inspectCodexSetup(plan).mcp.state).toBe('unowned');
    });

    // GBRAIN_DATABASE_URL override
    const dbUrlBox = box();
    await inBox(dbUrlBox, async () => {
      const plan = makePlan(dbUrlBox);
      await applyCodexSetup(plan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      const withDbUrl = readFileSync(codexToml(dbUrlBox), 'utf8').replace(/^env = .*\n/m, '')
        + `\n[mcp_servers.gbrain.env]\nGBRAIN_HOME = ${JSON.stringify(dbUrlBox.gbrainHome)}\nGBRAIN_DATABASE_URL = "postgres://example.invalid/other"\n`;
      writeFileSync(codexToml(dbUrlBox), withDbUrl);
      expect(inspectCodexSetup(plan).mcp.state).toBe('unowned');
    });

    // HOME and USERPROFILE overrides on default-home install
    for (const key of ['HOME', 'USERPROFILE'] as const) {
      const homeBox = box();
      await inBox(homeBox, async () => {
        const plan = makePlan(homeBox, { gbrainHomeEnv: undefined });
        await applyCodexSetup(plan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
        const withOverride = readFileSync(codexToml(homeBox), 'utf8')
          + `\n[mcp_servers.gbrain.env]\n${key} = "/opt/example/other-home"\n`;
        writeFileSync(codexToml(homeBox), withOverride);
        expect(inspectCodexSetup(plan).mcp.state).toBe('unowned');
      }, DEFAULT_HOME);
    }
  });

  test('A1 --remove edge cases: empty/commented subtables never orphan, recovery names user keys, kept receipt preserves sibling startup grace', async () => {
    // 1. Empty [mcp_servers.gbrain.env] on default-home install preserves server
    const emptyEnvBox = box();
    await inBox(emptyEnvBox, async () => {
      const plan = makePlan(emptyEnvBox, { gbrainHomeEnv: undefined });
      await applyCodexSetup(plan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      writeFileSync(codexToml(emptyEnvBox), readFileSync(codexToml(emptyEnvBox), 'utf8') + '\n[mcp_servers.gbrain.env]\n');
      const rem = await removeCodexSetup(readCodexSetupReceipt(codexReceipt(emptyEnvBox)).setup!, codexReceipt(emptyEnvBox), { dryRun: false });
      expect(rem.preserved).toContainEqual({ kind: 'mcp', reason: 'conflict' });
      expect(toml(emptyEnvBox).mcp_servers.gbrain.command).toBe(launcher(emptyEnvBox));
    }, DEFAULT_HOME);

    // 2. Empty [mcp_servers.gbrain.tools] and commented managed-only [mcp_servers.gbrain.env] both preserve server
    for (const kind of ['empty-tools', 'commented-env'] as const) {
      const b = box();
      await inBox(b, async () => {
        const plan = makePlan(b);
        await applyCodexSetup(plan, DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
        const baseCfg = readFileSync(codexToml(b), 'utf8');
        const nextCfg = kind === 'empty-tools'
          ? baseCfg + '\n[mcp_servers.gbrain.tools]\n'
          : baseCfg.replace(/^env = .*\n/m, '') + `\n[mcp_servers.gbrain.env]\n# pinned by user\nGBRAIN_HOME = ${JSON.stringify(b.gbrainHome)}\n`;
        writeFileSync(codexToml(b), nextCfg);
        const rem = await removeCodexSetup(readCodexSetupReceipt(codexReceipt(b)).setup!, codexReceipt(b), { dryRun: false });
        expect(rem.preserved).toContainEqual({ kind: 'mcp', reason: 'conflict' });
        expect(toml(b).mcp_servers.gbrain.command).toBe(launcher(b));
      });
    }

    // 3. Mixed .env recovery copy names user keys + kept receipt stays status:'installed' so sibling --remove keeps startup grace
    const shared = box();
    await inBox(shared, async () => {
      await applyCodexSetup(makePlan(shared), DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      await applyCodexSetup(makePlan(shared, { name: 'second' }), DEFAULT_CONSENT, { pluginOwner: null, brainCreated: false });
      const withMixed = readFileSync(codexToml(shared), 'utf8').replace(
        /^(\[mcp_servers\.gbrain\][\s\S]*?)^env = .*\n/m,
        '$1',
      ) + `\n[mcp_servers.gbrain.env]\nGBRAIN_HOME = ${JSON.stringify(shared.gbrainHome)}\nUSER_OPT = "1"\n`;
      writeFileSync(codexToml(shared), withMixed);

      const remFirst = await removeCodexSetup(readCodexSetupReceipt(codexReceipt(shared)).setup!, codexReceipt(shared), { dryRun: false });
      expect(remFirst.preserved).toContainEqual({ kind: 'mcp', reason: 'conflict' });
      const mcpStep = remFirst.steps.find((s) => s.step === 'mcp');
      expect(mcpStep?.detail).toContain('USER_OPT');
      expect(mcpStep?.detail).toContain('GBRAIN_HOME');
      expect(readJson(codexReceipt(shared)).status).toBe('installed');

      // Sibling --remove sees the kept server's installed receipt and keeps mcp_optional_startup_grace_ms = 0
      await removeCodexSetup(readCodexSetupReceipt(codexReceipt(shared, 'second')).setup!, codexReceipt(shared, 'second'), { dryRun: false });
      expect(toml(shared).mcp_optional_startup_grace_ms).toBe(0);
    });
  });
});
