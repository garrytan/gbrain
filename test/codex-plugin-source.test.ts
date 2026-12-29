/**
 * GBRA-2357: Codex clones a plugin marketplace in full and stops after 30 seconds, which this repository never fits, so
 * a gbrain plugin installed in Codex stayed on its first version.
 *
 * 1. Protects: `gbrain post-upgrade` moves the source the documented command wrote onto the small static repository, and
 *    changes nothing else; an entry the user chose himself stays byte for byte.
 * 2. Fails when: the old source stays, another key or a user's own entry changes, or a config Codex cannot read stops the upgrade.
 * 3. Real seams: the CLI against a temp HOME, and the refresh against real config files.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { CODEX_PLUGIN_SOURCE, moveCodexPluginSource } from '../src/core/setup/codex-plugin-source.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const entry = (source: string, rest = 'ref = "codex-plugin"\n') => `[marketplaces.gbrain]\nlast_updated = "2026-09-17T00:00:00Z"\nsource_type = "git"\nsource = "${source}"\n${rest}`;
const around = (table: string) => `model = "gpt-example"\n\n${table}\n[plugins."gbrain@gbrain"]\nenabled = true\n\n# mine\n[marketplaces.other]\nsource_type = "git"\nsource = "https://github.com/garrytan/gbrain.git"\nref = "codex-plugin"\n`;
const OLD = 'https://github.com/garrytan/gbrain.git';

function home(config: string) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-codex-source-'));
  roots.push(root);
  const path = join(root, '.codex', 'config.toml');
  mkdirSync(join(root, '.codex'));
  writeFileSync(path, config);
  return { root, path, text: () => readFileSync(path, 'utf8') };
}
async function move(config: string): Promise<{ text: string; lines: string[] }> {
  const h = home(config), lines: string[] = [];
  await withEnv({ CODEX_HOME: join(h.root, '.codex') }, async () => moveCodexPluginSource((l) => lines.push(l)));
  return { text: h.text(), lines };
}

describe('the Codex plugin source after an upgrade', () => {
  test('gbrain post-upgrade moves a stuck plugin, once', async () => {
    const h = home(around(entry(OLD)));
    const env = { HOME: h.root, GBRAIN_HOME: h.root, CODEX_HOME: undefined };
    const first = await runCli(['post-upgrade'], { env });
    expect(h.text(), first.stderr).toBe(around(entry(CODEX_PLUGIN_SOURCE)));
    expect(first.stdout).toContain('Codex updates the plugin the next time it starts');
    const second = await runCli(['post-upgrade'], { env });
    expect(second.stdout).not.toContain('Codex plugin:');
    expect(h.text()).toBe(around(entry(CODEX_PLUGIN_SOURCE)));
  }, 240_000);

  test.each([OLD, 'https://github.com/garrytan/gbrain'])('%s at the documented ref moves, and only its source line changes', async (source) => {
    const { text, lines } = await move(around(entry(source)));
    expect(text).toBe(around(entry(CODEX_PLUGIN_SOURCE)));
    expect(lines).toHaveLength(1);
  });

  test.each([
    ['no ref', entry(OLD, '')],
    ['another ref', entry(OLD, 'ref = "stable"\n')],
    ['sparse paths', entry(OLD, 'ref = "codex-plugin"\nsparse_paths = ["plugin"]\n')],
    ['ssh', entry('git@github.com:garrytan/gbrain.git')],
    ['a fork', entry('https://github.com/alice-example/gbrain.git')],
    ['a local folder', '[marketplaces.gbrain]\nsource_type = "local"\nsource = "/srv/gbrain"\n'],
    ['no entry', ''],
  ])('%s: the user\'s own choice stays', async (_name, table) => {
    expect(await move(around(table))).toEqual({ text: around(table), lines: [] });
  });

  test('an entry gbrain cannot edit is left alone and named with the command that fixes it; a broken config is left alone and named', async () => {
    const inline = `marketplaces = { gbrain = { source_type = "git", source = "${OLD}", ref = "codex-plugin" } }\n`;
    const { text, lines } = await move(inline);
    expect(text).toBe(inline);
    expect(lines.join('\n')).toContain(`codex plugin marketplace add ${CODEX_PLUGIN_SOURCE}`);
    const broken = await move('[marketplaces.gbrain\n');
    expect(broken.text).toBe('[marketplaces.gbrain\n');
    expect(broken.lines).toEqual([expect.stringContaining('could not be read')]);
  });
});
