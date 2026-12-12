#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { dataFrontmatter } from '../../src/core/data-frontmatter.ts';

const arg = process.argv.indexOf('--binary');
if (arg < 0 || !process.argv[arg + 1]) {
  console.error('usage: compiled-catalog-smoke.ts --binary <compiled gbrain>');
  process.exit(2);
}
const binary = resolve(process.argv[arg + 1]!);
const root = resolve(import.meta.dir, '../..');
const manifest = JSON.parse(readFileSync(join(root, 'openclaw.plugin.json'), 'utf8'));
const skills = (manifest.skills as string[]).map(dir => {
  const { data } = dataFrontmatter(readFileSync(join(root, dir, 'SKILL.md'), 'utf8'));
  assert.equal(typeof data.description, 'string', dir);
  return { name: basename(dir), description: String(data.description).trim() };
}).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const recipes = readdirSync(join(root, 'recipes')).filter(file => file.endsWith('.md')).map(file =>
  dataFrontmatter(readFileSync(join(root, 'recipes', file), 'utf8')));
const expected = recipes.map(({ data }) => `${data.id}:${data.category}`).sort();
const voice = recipes.find(r => r.data.id === 'agent-voice')!.content.trim();
assert.ok(voice.length > 50);
const temp = mkdtempSync(join(tmpdir(), 'gbrain-catalog-smoke-'));
const home = join(temp, 'home');
const env: Record<string, string> = {
  HOME: home, USERPROFILE: home, GBRAIN_HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin',
  GBRAIN_NO_BANNER: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_BACKUP_CHECK: '0', GBRAIN_SWEEP: '0',
};
for (const name of ['SystemRoot', 'WINDIR', 'ComSpec']) if (process.env[name]) env[name] = process.env[name]!;

function run(cwd: string, args: string[], exit = 0) {
  const result = Bun.spawnSync([binary, ...args], { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
  const stderr = result.stderr.toString();
  assert.equal(result.exitCode, exit, `${args.join(' ')}: ${stderr}`);
  return { stdout: result.stdout.toString(), stderr };
}

try {
  mkdirSync(home);
  for (const mode of ['empty', 'hostile']) {
    const cwd = join(temp, mode);
    mkdirSync(cwd);
    if (mode === 'hostile') {
      mkdirSync(join(cwd, 'src'));
      writeFileSync(join(cwd, 'src/cli.ts'), '');
      writeFileSync(join(cwd, 'openclaw.plugin.json'), JSON.stringify({ ...manifest, skills: ['skills/local-example'] }));
      mkdirSync(join(cwd, 'recipes'));
      writeFileSync(join(cwd, 'recipes/agent-voice.md'), '---\nid: local-example\n---\nwrong-file');
      writeFileSync(join(cwd, 'recipes/other.md'), '---\nid: agent-voice\n---\nwrong-id');
      writeFileSync(join(cwd, 'agent-voice'), 'not a recipe');
    }
    const catalog = JSON.parse(run(cwd, ['skillpack', 'list', '--json']).stdout);
    assert.deepEqual(catalog, { name: manifest.name, version: manifest.version, skills });
    assert.ok(run(cwd, ['skillpack', 'list']).stdout.includes(`${skills.length} skills`));
    const groups: Record<string, { id: string; category: string }[]> = JSON.parse(run(cwd, ['integrations', 'list', '--json']).stdout);
    assert.deepEqual(Object.values(groups).flat().map(r => `${r.id}:${r.category}`).sort(), expected);
    assert.ok(run(cwd, ['integrations', 'show', 'agent-voice']).stdout.includes(voice));
    assert.equal(JSON.parse(run(cwd, ['integrations', 'test', 'agent-voice', '--json']).stdout).valid, true);
    if (mode === 'hostile') continue;
    for (const cmd of ['show', 'status', 'test']) {
      const prefix = ['integrations', cmd];
      for (const help of ['--help', '-h']) assert.match(run(cwd, [...prefix, help]).stdout, /Usage:/);
      for (const [args, code, exit] of [
        [[], 'invalid_params', 2], [['nonexistent'], 'not_found', 1], [['brain'], 'ambiguous_id', 1],
      ] as const) {
        for (const json of [false, true]) {
          const { stdout, stderr } = run(cwd, [...prefix, ...args, ...(json ? ['--json'] : [])], exit);
          assert.ok(stderr.includes('gbrain integrations list --json') && stderr.includes(`gbrain integrations ${cmd} agent-voice`), stderr);
          if (!json) continue;
          const error = JSON.parse(stdout);
          assert.equal(error.code, code);
          if (code === 'ambiguous_id') assert.ok(error.candidates.length > 1);
        }
      }
    }
  }
  console.log(`Compiled catalog smoke passed: ${skills.length} skills, ${expected.length} recipes, empty and hostile working directories`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
