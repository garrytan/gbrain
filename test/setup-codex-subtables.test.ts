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
import { codexDir, codexReceipt, codexToml, createSetupFixture, launcher, readJson, setup, toml } from './helpers/setup-fixture.ts';

const { box, cleanup } = createSetupFixture();
afterAll(cleanup);
const DEFAULT_HOME = { GBRAIN_HOME: undefined };

describe('gbrain setup codex: preserves [mcp_servers.<name>.tools.*] and [mcp_servers.<name>.env] subtables', () => {
  test('idempotent re-run succeeds and preserves [mcp_servers.gbrain.tools.<tool>] verbatim', async () => {
    const b = box();
    expect((await setup(b, ['codex', '--json'])).exitCode).toBe(0);
    const guardBlock = [
      '',
      '# gskills guard',
      '[mcp_servers.gbrain.tools.put_page]',
      'approval_mode = "prompt"',
      '',
      '[mcp_servers.gbrain.tools.delete_page]',
      'approval_mode = "prompt"',
      'enabled = true',
      '',
    ].join('\n');
    const withGuard = readFileSync(codexToml(b), 'utf8') + guardBlock;
    writeFileSync(codexToml(b), withGuard);

    const again = await setup(b, ['codex', '--json']);
    expect(again.exitCode, again.stdout + again.stderr).toBe(0);
    expect(again.doc.code).toBeUndefined();
    expect(again.doc.steps.find((s: any) => s.step === 'mcp').action).toBe('keep');
    expect(readFileSync(codexToml(b), 'utf8')).toBe(withGuard);
    expect(toml(b).mcp_servers.gbrain.tools).toEqual({
      put_page: { approval_mode: 'prompt' },
      delete_page: { approval_mode: 'prompt', enabled: true },
    });
  }, 60_000);

  test('idempotent re-run succeeds and preserves [mcp_servers.gbrain.env] subtable (default home + user overrides)', async () => {
    const b = box();
    expect((await setup(b, ['codex', '--json'], DEFAULT_HOME)).exitCode).toBe(0);
    const envBlock = [
      '',
      '# user env overrides',
      '[mcp_servers.gbrain.env]',
      'CUSTOM_DEBUG = "1"',
      'NO_COLOR = "true"',
      '',
    ].join('\n');
    const withEnv = readFileSync(codexToml(b), 'utf8') + envBlock;
    writeFileSync(codexToml(b), withEnv);

    const again = await setup(b, ['codex', '--json'], DEFAULT_HOME);
    expect(again.exitCode, again.stdout + again.stderr).toBe(0);
    expect(again.doc.code).toBeUndefined();
    expect(again.doc.steps.find((s: any) => s.step === 'mcp').action).toBe('keep');
    expect(readFileSync(codexToml(b), 'utf8')).toBe(withEnv);
    expect(toml(b).mcp_servers.gbrain.env).toEqual({ CUSTOM_DEBUG: '1', NO_COLOR: 'true' });
  }, 60_000);

  test('idempotent re-run succeeds and preserves both [mcp_servers.gbrain.env] (with matching GBRAIN_HOME) and [mcp_servers.gbrain.tools.*] verbatim', async () => {
    const b = box();
    expect((await setup(b, ['codex', '--json'])).exitCode).toBe(0);
    // Replace inline env = { GBRAIN_HOME = ... } with [mcp_servers.gbrain.env] subtable + user override + tools policy
    const raw = readFileSync(codexToml(b), 'utf8').replace(/^env = .*\n/m, '');
    const combined = [
      raw.trimEnd(),
      '',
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

    const again = await setup(b, ['codex', '--json']);
    expect(again.exitCode, again.stdout + again.stderr).toBe(0);
    expect(again.doc.code).toBeUndefined();
    expect(again.doc.steps.find((s: any) => s.step === 'mcp').action).toBe('keep');
    expect(readFileSync(codexToml(b), 'utf8')).toBe(combined);
  }, 60_000);

  test('updating --surface and --source rewrites [mcp_servers.gbrain] while preserving both [mcp_servers.gbrain.env] and [mcp_servers.gbrain.tools.*]', async () => {
    const b = box();
    expect((await setup(b, ['codex', '--json'])).exitCode).toBe(0);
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

    const updatedSurface = await setup(b, ['codex', '--surface', 'verbs', '--json']);
    expect(updatedSurface.exitCode, updatedSurface.stdout + updatedSurface.stderr).toBe(0);
    const afterSurface = readFileSync(codexToml(b), 'utf8');
    expect(afterSurface).toContain('# user env block\n[mcp_servers.gbrain.env]');
    expect(afterSurface).toContain('USER_CUSTOM_FLAG = "keep-me"');
    expect(afterSurface).toContain('# gskills guard\n[mcp_servers.gbrain.tools.put_page]\napproval_mode = "prompt"');
    expect(toml(b).mcp_servers.gbrain.args).toContain('verbs');
    expect(toml(b).mcp_servers.gbrain.env).toEqual({ GBRAIN_HOME: b.gbrainHome, USER_CUSTOM_FLAG: 'keep-me' });
    expect(toml(b).mcp_servers.gbrain.tools).toEqual({ put_page: { approval_mode: 'prompt' } });

    const updatedSource = await setup(b, ['codex', '--surface', 'verbs', '--source', 'default', '--json']);
    expect(updatedSource.exitCode, updatedSource.stdout + updatedSource.stderr).toBe(0);
    expect(toml(b).mcp_servers.gbrain.env).toEqual({ GBRAIN_HOME: b.gbrainHome, GBRAIN_SOURCE: 'default', USER_CUSTOM_FLAG: 'keep-me' });
    expect(toml(b).mcp_servers.gbrain.tools).toEqual({ put_page: { approval_mode: 'prompt' } });

    const idempotent = await setup(b, ['codex', '--surface', 'verbs', '--source', 'default', '--json']);
    expect(idempotent.exitCode, idempotent.stdout + idempotent.stderr).toBe(0);
    expect(idempotent.doc.steps.find((s: any) => s.step === 'mcp').action).toBe('keep');
  }, 60_000);

  test('adopting a plain serve entry with GBRAIN_HOME in [mcp_servers.gbrain.env] succeeds and keeps the subtable (GBRA-950)', async () => {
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

    const r = await setup(b, ['codex', '--json']);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    expect(r.doc.code).toBeUndefined();
    expect(toml(b).mcp_servers.gbrain.command).toBe(launcher(b));
    expect(toml(b).mcp_servers.gbrain.env).toEqual({ GBRAIN_HOME: b.gbrainHome });
    expect(readJson(codexReceipt(b)).mcp_adopted).toBe(true);
    expect(readFileSync(codexToml(b), 'utf8')).toContain('[mcp_servers.gbrain.env]');

    const again = await setup(b, ['codex', '--json']);
    expect(again.exitCode, again.stdout + again.stderr).toBe(0);
    expect(again.doc.steps.find((s: any) => s.step === 'mcp').action).toBe('keep');
  }, 60_000);

  test('fresh install tolerates pre-existing [mcp_servers.gbrain.tools.*]; --remove preserves server until user deletes subtables, then removes cleanly', async () => {
    const b = box();
    mkdirSync(codexDir(b), { recursive: true });
    const guardOnly = '# gskills guard\n[mcp_servers.gbrain.tools.put_page]\napproval_mode = "prompt"\n';
    writeFileSync(codexToml(b), guardOnly);

    const installed = await setup(b, ['codex', '--json']);
    expect(installed.exitCode, installed.stdout + installed.stderr).toBe(0);
    expect(toml(b).mcp_servers.gbrain.command).toBe(launcher(b));
    expect(toml(b).mcp_servers.gbrain.tools).toEqual({ put_page: { approval_mode: 'prompt' } });

    // --remove preserves the functioning server entry rather than leaving an orphaned tools subtable with no transport.
    const firstRemove = await setup(b, ['codex', '--remove', '--json']);
    expect(firstRemove.exitCode, firstRemove.stdout + firstRemove.stderr).toBe(0);
    expect(firstRemove.doc.preserved).toContainEqual({ kind: 'mcp', reason: 'conflict' });
    expect(toml(b).mcp_servers.gbrain.command).toBe(launcher(b));
    expect(toml(b).mcp_servers.gbrain.tools).toEqual({ put_page: { approval_mode: 'prompt' } });
    expect(existsSync(codexReceipt(b))).toBe(true);

    // Once the user deletes the subtable, re-running --remove deletes [mcp_servers.gbrain] and the receipt cleanly.
    writeFileSync(codexToml(b), readFileSync(codexToml(b), 'utf8').replace(guardOnly, ''));
    const secondRemove = await setup(b, ['codex', '--remove', '--json']);
    expect(secondRemove.exitCode, secondRemove.stdout + secondRemove.stderr).toBe(0);
    expect(secondRemove.doc.preserved).toEqual([]);
    expect(toml(b).mcp_servers?.gbrain).toBeUndefined();
    expect(existsSync(codexReceipt(b))).toBe(false);
  }, 60_000);

  test('--remove preserves server when [mcp_servers.gbrain.env] has user keys, allows later setup updates, and drops managed-only env subtable cleanly', async () => {
    const b = box();
    expect((await setup(b, ['codex', '--json'])).exitCode).toBe(0);

    // Move GBRAIN_HOME into [ mcp_servers."gbrain".env ] (quoted/spaced header + single-quoted key) alongside a user key, then add --source default.
    const withoutInlineEnv = readFileSync(codexToml(b), 'utf8').replace(/^env = .*\n/m, '');
    writeFileSync(
      codexToml(b),
      `${withoutInlineEnv}\n# user env overrides\n[ mcp_servers."gbrain".env ]\n'GBRAIN_HOME' = ${JSON.stringify(b.gbrainHome)}\nUSER_FLAG = "keep"\n`,
    );
    const withSource = await setup(b, ['codex', '--source', 'default', '--json']);
    expect(withSource.exitCode, withSource.stdout + withSource.stderr).toBe(0);
    expect(toml(b).mcp_servers.gbrain.env).toEqual({
      GBRAIN_HOME: b.gbrainHome,
      GBRAIN_SOURCE: 'default',
      USER_FLAG: 'keep',
    });

    // --remove preserves the functioning server + env subtable (no orphan, no deleted pre-existing keys) and keeps entry_hash in receipt.
    const kept = await setup(b, ['codex', '--remove', '--json']);
    expect(kept.exitCode, kept.stdout + kept.stderr).toBe(0);
    expect(kept.doc.preserved).toContainEqual({ kind: 'mcp', reason: 'conflict' });
    expect(toml(b).mcp_servers.gbrain.env).toEqual({
      GBRAIN_HOME: b.gbrainHome,
      GBRAIN_SOURCE: 'default',
      USER_FLAG: 'keep',
    });

    // Re-running setup still recognizes ownership (updating --surface cleanly) while preserving the existing source pin and USER_FLAG.
    const reinstalled = await setup(b, ['codex', '--surface', 'verbs', '--json']);
    expect(reinstalled.exitCode, reinstalled.stdout + reinstalled.stderr).toBe(0);
    expect(toml(b).mcp_servers.gbrain.args).toContain('verbs');
    expect(toml(b).mcp_servers.gbrain.env).toEqual({
      GBRAIN_HOME: b.gbrainHome,
      GBRAIN_SOURCE: 'default',
      USER_FLAG: 'keep',
    });

    // When [mcp_servers.gbrain.env] has only managed keys, --remove drops both server and empty env subtable cleanly.
    writeFileSync(
      codexToml(b),
      readFileSync(codexToml(b), 'utf8').replace(/^# user env overrides\n/m, '').replace(/^USER_FLAG = .*\n/m, ''),
    );
    const removedClean = await setup(b, ['codex', '--remove', '--json']);
    expect(removedClean.exitCode, removedClean.stdout + removedClean.stderr).toBe(0);
    expect(removedClean.doc.preserved).toEqual([]);
    expect(toml(b).mcp_servers?.gbrain).toBeUndefined();
    expect(existsSync(codexReceipt(b))).toBe(false);
  }, 60_000);

  test('still refuses genuine foreign conflicts even when valid subtables are present', async () => {
    const toolsTail = '\n# gskills guard\n[mcp_servers.gbrain.tools.put_page]\napproval_mode = "prompt"\n';
    const envTail = '\n[mcp_servers.gbrain.env]\nUSER_CUSTOM_FLAG = "1"\n';

    // 1. Foreign binary + valid tools/env subtables
    const foreignBin = box();
    mkdirSync(codexDir(foreignBin), { recursive: true });
    const foreignBinCfg = `[mcp_servers.gbrain]\ncommand = "/opt/other/gbrain"\nargs = ["serve"]\n${envTail}${toolsTail}`;
    writeFileSync(codexToml(foreignBin), foreignBinCfg);
    const rBin = await setup(foreignBin, ['codex', '--json'], DEFAULT_HOME);
    expect(rBin.exitCode).toBe(1);
    expect(rBin.doc).toMatchObject({ code: 'setup_owner_conflict', reason: 'unowned_entry' });
    expect(readFileSync(codexToml(foreignBin), 'utf8')).toBe(foreignBinCfg);

    // 2. Foreign remote URL + valid tools subtable
    const remoteBox = box();
    mkdirSync(codexDir(remoteBox), { recursive: true });
    const remoteCfg = `[mcp_servers.gbrain]\nurl = "https://brain.example.test/mcp"\nhttp_headers = { Authorization = "Bearer x" }\n${toolsTail}`;
    writeFileSync(codexToml(remoteBox), remoteCfg);
    const rRemote = await setup(remoteBox, ['codex', '--json']);
    expect(rRemote.exitCode).toBe(1);
    expect(rRemote.doc.code).toBe('setup_hosted_connection');
    expect(readFileSync(codexToml(remoteBox), 'utf8')).toBe(remoteCfg);

    // 3. Different GBRAIN_HOME in [mcp_servers.gbrain.env]
    const otherHome = box();
    expect((await setup(otherHome, ['codex', '--json'])).exitCode).toBe(0);
    const swappedHome = readFileSync(codexToml(otherHome), 'utf8').replace(/^env = .*\n/m, '')
      + '\n[mcp_servers.gbrain.env]\nGBRAIN_HOME = "/opt/example/other-brain"\n';
    writeFileSync(codexToml(otherHome), swappedHome);
    const rHome = await setup(otherHome, ['codex', '--json']);
    expect(rHome.exitCode).toBe(1);
    expect(rHome.doc).toMatchObject({ code: 'setup_owner_conflict', reason: 'unowned_entry' });
    expect(readFileSync(codexToml(otherHome), 'utf8')).toBe(swappedHome);

    // 4. GBRAIN_DATABASE_URL in [mcp_servers.gbrain.env] routes to another DB -> refused as setup_owner_conflict
    const dbUrlBox = box();
    expect((await setup(dbUrlBox, ['codex', '--json'])).exitCode).toBe(0);
    const withDbUrl = readFileSync(codexToml(dbUrlBox), 'utf8').replace(/^env = .*\n/m, '')
      + `\n[mcp_servers.gbrain.env]\nGBRAIN_HOME = ${JSON.stringify(dbUrlBox.gbrainHome)}\nGBRAIN_DATABASE_URL = "postgres://example.invalid/other"\n`;
    writeFileSync(codexToml(dbUrlBox), withDbUrl);
    const rDbUrl = await setup(dbUrlBox, ['codex', '--json']);
    expect(rDbUrl.exitCode).toBe(1);
    expect(rDbUrl.doc).toMatchObject({ code: 'setup_owner_conflict', reason: 'unowned_entry' });
    expect(readFileSync(codexToml(dbUrlBox), 'utf8')).toBe(withDbUrl);

    // 5. Dotted-key plain serve entry and dotted-key subtable both refuse cleanly with coded conflict and no stray receipt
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
  }, 60_000);

  test('A1 edge cases: HOME override refuses, empty/commented subtables never orphan, recovery names user keys, kept receipt stays installed', async () => {
    // 1. HOME in [mcp_servers.gbrain.env] on default-home install -> refused as setup_owner_conflict
    const homeBox = box();
    expect((await setup(homeBox, ['codex', '--json'], DEFAULT_HOME)).exitCode).toBe(0);
    const withHomeOverride = readFileSync(codexToml(homeBox), 'utf8')
      + '\n[mcp_servers.gbrain.env]\nHOME = "/opt/example/other-home"\n';
    writeFileSync(codexToml(homeBox), withHomeOverride);
    const rHomeOverride = await setup(homeBox, ['codex', '--json'], DEFAULT_HOME);
    expect(rHomeOverride.exitCode).toBe(1);
    expect(rHomeOverride.doc).toMatchObject({ code: 'setup_owner_conflict', reason: 'unowned_entry' });
    expect(readFileSync(codexToml(homeBox), 'utf8')).toBe(withHomeOverride);

    // 2. Empty [mcp_servers.gbrain.env], empty [mcp_servers.gbrain.tools], and commented managed-only .env preserve the server on --remove (never leave a transport-less header)
    for (const extraBlock of [
      '\n[mcp_servers.gbrain.env]\n',
      '\n[mcp_servers.gbrain.tools]\n',
      null, // commented managed-only .env built below
    ]) {
      const b = box();
      expect((await setup(b, ['codex', '--json'])).exitCode).toBe(0);
      const baseCfg = readFileSync(codexToml(b), 'utf8');
      const nextCfg = extraBlock !== null
        ? baseCfg + extraBlock
        : baseCfg.replace(/^env = .*\n/m, '') + `\n[mcp_servers.gbrain.env]\n# pinned by user\nGBRAIN_HOME = ${JSON.stringify(b.gbrainHome)}\n`;
      // For empty .env on default home, use DEFAULT_HOME so fingerprint still matches
      if (extraBlock === '\n[mcp_servers.gbrain.env]\n') {
        const bd = box();
        expect((await setup(bd, ['codex', '--json'], DEFAULT_HOME)).exitCode).toBe(0);
        writeFileSync(codexToml(bd), readFileSync(codexToml(bd), 'utf8') + extraBlock);
        const rem = await setup(bd, ['codex', '--remove', '--json'], DEFAULT_HOME);
        expect(rem.exitCode, rem.stdout + rem.stderr).toBe(0);
        expect(rem.doc.preserved).toContainEqual({ kind: 'mcp', reason: 'conflict' });
        expect(toml(bd).mcp_servers.gbrain.command).toBe(launcher(bd));
        continue;
      }
      writeFileSync(codexToml(b), nextCfg);
      const rem = await setup(b, ['codex', '--remove', '--json']);
      expect(rem.exitCode, rem.stdout + rem.stderr).toBe(0);
      expect(rem.doc.preserved).toContainEqual({ kind: 'mcp', reason: 'conflict' });
      expect(toml(b).mcp_servers.gbrain.command).toBe(launcher(b));
    }

    // 3 & 4. Mixed .env recovery copy names user keys (not whole table) and kept receipt stays status:'installed' so a sibling --remove keeps startup grace
    const shared = box();
    expect((await setup(shared, ['codex', '--json'])).exitCode).toBe(0);
    expect((await setup(shared, ['codex', '--name', 'second', '--json'])).exitCode).toBe(0);
    const withMixed = readFileSync(codexToml(shared), 'utf8').replace(
      /^(\[mcp_servers\.gbrain\][\s\S]*?)^env = .*\n/m,
      '$1',
    ) + `\n[mcp_servers.gbrain.env]\nGBRAIN_HOME = ${JSON.stringify(shared.gbrainHome)}\nUSER_OPT = "1"\n`;
    writeFileSync(codexToml(shared), withMixed);

    const remFirst = await setup(shared, ['codex', '--remove', '--json']);
    expect(remFirst.exitCode, remFirst.stdout + remFirst.stderr).toBe(0);
    expect(remFirst.doc.preserved).toContainEqual({ kind: 'mcp', reason: 'conflict' });
    const mcpStep = remFirst.doc.steps.find((s: any) => s.step === 'mcp');
    expect(mcpStep.detail).toContain('USER_OPT');
    expect(mcpStep.detail).toContain('GBRAIN_HOME');
    expect(readJson(codexReceipt(shared)).status).toBe('installed');

    // Sibling --remove sees the kept server's installed receipt and keeps mcp_optional_startup_grace_ms = 0
    const remSecond = await setup(shared, ['codex', '--name', 'second', '--remove', '--json']);
    expect(remSecond.exitCode, remSecond.stdout + remSecond.stderr).toBe(0);
    expect(toml(shared).mcp_optional_startup_grace_ms).toBe(0);
  }, 120_000);
});
