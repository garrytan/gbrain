/**
 * Codex writes a new table after its last sibling and leaves comments where they are, so a server from `codex mcp add`, a
 * folder it was told to trust or another hook's trust entry lands between gbrain's begin and end markers in config.toml
 * (#13410; #6799 met the same placement for tool approvals). Rewriting or removing gbrain's part must keep all of it.
 * Synthetic files; no Codex, no database.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeCodexHooks, writeCodexHooks } from '../src/core/bootstrap/codex-hooks.ts';
import { detectForeignCodexServer, removeCodexHttpServerBlock, removeCodexTomlTable, writeCodexHttpServerBlock } from '../src/core/bootstrap/codex-toml.ts';
import { CODEX_TOML_BLOCK_BEGIN, CODEX_TOML_BLOCK_END } from '../src/core/bootstrap/host-specs.ts';

const SERVER = { name: 'gbrain', url: 'http://127.0.0.1:3131/mcp', bearerToken: 'example-old' };
const NEXT = { ...SERVER, bearerToken: 'example-new' };
const HELPER = { name: 'gbrain', url: SERVER.url, headersHelper: 'example-helper' };
const NOTES = '# my notes server\n[mcp_servers.notes]\ncommand = "npx"\nargs = [\n  "-y",\n  "notes-server",\n]\n';
const NOTES_VALUE = { command: 'npx', args: ['-y', 'notes-server'] };
const TRUST = '[projects."/work/app"]\ntrust_level = "trusted"\n';
const TRUST_VALUE = { '/work/app': { trust_level: 'trusted' } };
const APPROVAL = '[mcp_servers.gbrain.tools.search]\napproval_mode = "approve"\n';

let dir: string;
let config: string;
const text = () => readFileSync(config, 'utf8');
const parsed = (path = config) => Bun.TOML.parse(readFileSync(path, 'utf8')) as Record<string, any>;
/** What Codex leaves: gbrain's block with `tables` above its end marker. */
function codexWroteInside(...tables: string[]) {
  writeFileSync(config, 'model = "example-model"\n');
  writeCodexHttpServerBlock(config, SERVER);
  writeFileSync(config, text().replace(CODEX_TOML_BLOCK_END, () => `${tables.map((t) => `\n${t}`).join('')}${CODEX_TOML_BLOCK_END}`));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gb-codex-user-tables-'));
  config = join(dir, 'config.toml');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the MCP server block', () => {
  test('a rewrite keeps another server and a trusted folder, outside the block, and is stable', () => {
    codexWroteInside(APPROVAL, NOTES, TRUST);
    writeCodexHttpServerBlock(config, NEXT);
    expect(parsed()).toEqual({
      model: 'example-model',
      projects: TRUST_VALUE,
      mcp_servers: {
        notes: NOTES_VALUE,
        gbrain: { url: SERVER.url, http_headers: { Authorization: 'Bearer example-new' }, tools: { search: { approval_mode: 'approve' } } },
      },
    });
    const once = text();
    expect(once).not.toContain('example-old');
    expect(once.slice(once.indexOf(CODEX_TOML_BLOCK_BEGIN))).not.toMatch(/notes|projects/);
    expect(once).toContain('# my notes server\n[mcp_servers.notes]');
    writeCodexHttpServerBlock(config, NEXT);
    expect(text()).toBe(once);
  });

  test('CRLF: a rewrite keeps them too', () => {
    codexWroteInside(NOTES);
    writeFileSync(config, text().replace(/\n/g, '\r\n'));
    writeCodexHttpServerBlock(config, NEXT);
    expect(parsed().mcp_servers.notes).toEqual(NOTES_VALUE);
    expect(text().replace(/\r\n/g, '')).not.toContain('\n');
  });

  test('removing gbrain keeps them', () => {
    codexWroteInside(NOTES, TRUST);
    expect(removeCodexHttpServerBlock(config, 'gbrain').removed).toBe(true);
    expect(parsed()).toEqual({ model: 'example-model', mcp_servers: { notes: NOTES_VALUE }, projects: TRUST_VALUE });
  });

  test('the switch to a headers helper keeps them in the file and in the backup, and the token in neither', () => {
    codexWroteInside(NOTES);
    const { backupPath } = writeCodexHttpServerBlock(config, HELPER);
    expect(parsed().mcp_servers.notes).toEqual(NOTES_VALUE);
    expect(parsed(backupPath!).mcp_servers.notes).toEqual(NOTES_VALUE);
    expect(text() + readFileSync(backupPath!, 'utf8')).not.toContain('example-old');
  });

  test('values that look like table headers do not confuse it', () => {
    const tricky = '[mcp_servers.tricky]\ncommand = "x"\nargs = [\n["[mcp_servers.gbrain]"],\n]\nnote = """\n[projects."/not/a/table"]\n# gbrain\n"""\n';
    codexWroteInside(tricky, TRUST);
    const before = parsed().mcp_servers.tricky;
    writeCodexHttpServerBlock(config, NEXT);
    expect(parsed().mcp_servers.tricky).toEqual(before);
    expect(parsed().projects).toEqual(TRUST_VALUE);
  });

  test('inside settings it cannot separate: refuses and leaves the file as it was', () => {
    codexWroteInside(NOTES);
    writeFileSync(config, text().replace('[mcp_servers.gbrain]', 'stray = true\n[mcp_servers.gbrain]'));
    const before = text();
    expect(() => writeCodexHttpServerBlock(config, NEXT)).toThrow(/inside the gbrain-managed block/);
    expect(() => removeCodexHttpServerBlock(config, 'gbrain')).toThrow(/inside the gbrain-managed block/);
    expect(text()).toBe(before);
  });

  const REMOTE = '[mcp_servers.remote]\nurl = "https://example.com/mcp"\nhttp_headers = { Authorization = "Bearer example-theirs" }\n';
  const gbrainIsGone = () => { removeCodexTomlTable(config, ['mcp_servers', 'gbrain']); expect(parsed().mcp_servers?.gbrain).toBeUndefined(); expect(text()).toContain(CODEX_TOML_BLOCK_END); };

  for (const [name, run] of [
    ['a write', () => { writeCodexHttpServerBlock(config, NEXT); expect(parsed().mcp_servers.gbrain.http_headers.Authorization).toBe('Bearer example-new'); }],
    ['a removal', () => { removeCodexHttpServerBlock(config, 'gbrain'); }],
  ] as const) {
    test(`gbrain's server is gone but its markers are there: ${name} keeps every table`, () => {
      codexWroteInside(NOTES, TRUST);
      gbrainIsGone();
      run();
      expect(parsed().mcp_servers.notes).toEqual(NOTES_VALUE);
      expect(parsed().projects).toEqual(TRUST_VALUE);
      codexWroteInside(TRUST);
      gbrainIsGone();
      run();
      expect(parsed().projects).toEqual(TRUST_VALUE);
    });

    test(`only a server that could be gbrain's or the user's is left: ${name} stops and changes nothing`, () => {
      codexWroteInside(REMOTE);
      gbrainIsGone();
      const before = text();
      expect(run).toThrow(/remote could be yours/);
      expect(text()).toBe(before);
    });

    test(`tables above gbrain's own inside the block: ${name} keeps them and drops the old token`, () => {
      for (const first of [NOTES, REMOTE, TRUST, '[mcp_servers]\nnotes = { command = "npx" }\n', APPROVAL]) {
        writeFileSync(config, '');
        writeCodexHttpServerBlock(config, SERVER);
        writeFileSync(config, text().replace('[mcp_servers.gbrain]', () => `${first}\n[mcp_servers.gbrain]`));
        const { gbrain: _gbrain, ...others } = parsed().mcp_servers;
        const { projects } = parsed();
        run();
        const { gbrain: _after, ...kept } = parsed().mcp_servers ?? {};
        expect([kept, parsed().projects]).toEqual([others, projects]);
        expect(text()).not.toContain('example-old');
      }
    });
  }

  test('a server gbrain did not write under its name is not taken for gbrain\'s', () => {
    writeFileSync(config, `${CODEX_TOML_BLOCK_BEGIN}\n[mcp_servers.gbrain]\ncommand = "npx"\n${CODEX_TOML_BLOCK_END}\n`);
    expect(detectForeignCodexServer(text(), 'gbrain')).toBe(true);
    expect(() => writeCodexHttpServerBlock(config, NEXT)).toThrow(/already defined/);
    removeCodexHttpServerBlock(config, 'gbrain');
    expect(parsed()).toEqual({ mcp_servers: { gbrain: { command: 'npx' } } });
  });

  test('settings added to gbrain\'s own server survive a rewrite, a rename and the switch to a helper', () => {
    const added = '[mcp_servers.gbrain.env]\nMY_FLAG = "keep-me"\n[mcp_servers.gbrain.tools.get]\nallowed_paths = ["/a", "/b"]\nlimits = { rows = 5 }\n';
    const values = {
      startup_timeout_sec: 30, enabled: false, disabled_tools: ['put_page'], env: { MY_FLAG: 'keep-me' },
      tools: { search: { approval_mode: 'approve' }, get: { allowed_paths: ['/a', '/b'], limits: { rows: 5 } } },
    };
    for (const next of [NEXT, { ...NEXT, name: 'brain' }, HELPER]) {
      codexWroteInside(APPROVAL, added);
      writeFileSync(config, text().replace('[mcp_servers.gbrain]\n', '[mcp_servers.gbrain]\nstartup_timeout_sec = 30\nenabled = false\ndisabled_tools = ["put_page"]\n'));
      const { backupPath } = writeCodexHttpServerBlock(config, next);
      expect(Object.keys(parsed().mcp_servers)).toEqual([next.name]);
      expect(parsed().mcp_servers[next.name]).toMatchObject(values);
      expect(text()).not.toContain('example-old');
      expect(readFileSync(backupPath!, 'utf8')).toContain('MY_FLAG = "keep-me"');
      const once = text();
      writeCodexHttpServerBlock(config, next);
      expect(text()).toBe(once);
    }
  });

  test('an HTTP header the user added is not dropped: it stops and names it', () => {
    codexWroteInside();
    writeFileSync(config, text().replace('http_headers = {', 'http_headers = { X-Team = "a",'));
    const before = text();
    expect(() => writeCodexHttpServerBlock(config, NEXT)).toThrow(/X-Team/);
    expect(text()).toBe(before);
  });

  test('a rename onto a name that has only tool settings stops: the old server and its token would stay behind', () => {
    codexWroteInside('[mcp_servers.brain.tools.search]\napproval_mode = "approve"\n');
    const before = text();
    for (const next of [NEXT, HELPER]) expect(() => writeCodexHttpServerBlock(config, { ...next, name: 'brain' })).toThrow(/gbrain could be/);
    expect(() => removeCodexHttpServerBlock(config, 'brain')).toThrow(/gbrain could be/);
    expect(text()).toBe(before);
    writeCodexHttpServerBlock(config, NEXT);
    expect(Object.keys(parsed().mcp_servers).sort()).toEqual(['brain', 'gbrain']);
    expect(text()).not.toContain('example-old');
  });

  test('the switch to a helper under another name leaves the old token nowhere', () => {
    codexWroteInside();
    const { backupPath } = writeCodexHttpServerBlock(config, { ...HELPER, name: 'brain' });
    expect(Object.keys(parsed().mcp_servers)).toEqual(['brain']);
    expect(text() + readFileSync(backupPath!, 'utf8')).not.toContain('example-old');
  });

  test('a commented-out server at the end of the block is kept', () => {
    codexWroteInside('# [mcp_servers.later]\n# command = "npx"\n');
    writeCodexHttpServerBlock(config, NEXT);
    expect(text()).toContain('# [mcp_servers.later]\n# command = "npx"\n');
  });

  test('control: with only gbrain\'s own tables inside, a rename or removal leaves nothing behind', () => {
    codexWroteInside(APPROVAL);
    writeCodexHttpServerBlock(config, { ...NEXT, name: 'brain' });
    expect(Object.keys(parsed().mcp_servers)).toEqual(['brain']);
    codexWroteInside(APPROVAL);
    removeCodexHttpServerBlock(config, 'gbrain');
    expect(text()).toBe('model = "example-model"\n');
  });
});

describe('the hook trust block', () => {
  const files = () => ({ hooksPath: join(dir, 'hooks.json'), configPath: config });
  const theirs = '/home/example/.codex/hooks.json:stop:0:0';
  function trusted() {
    const { trustKey } = writeCodexHooks({ gbrainBin: '/opt/example/gbrain', ...files() });
    const lines = text().trimEnd().split('\n');
    lines.splice(-1, 0, '', `[hooks.state.${JSON.stringify(theirs)}]`, 'trusted_hash = "sha256:0011"', '', ...TRUST.trimEnd().split('\n'));
    writeFileSync(config, `${lines.join('\n')}\n`);
    return trustKey!;
  }

  test("a rewrite and a removal keep another hook's trust and a trusted folder", () => {
    const ours = trusted();
    expect(writeCodexHooks({ gbrainBin: '/opt/example/gbrain-2', ...files() }).ok).toBe(true);
    expect(Object.keys(parsed().hooks.state).sort()).toEqual([theirs, ours].sort());
    expect(parsed().projects).toEqual(TRUST_VALUE);
    expect(removeCodexHooks(files()).removed).toBe(true);
    expect(parsed()).toEqual({ hooks: { state: { [theirs]: { trusted_hash: 'sha256:0011' } } }, projects: TRUST_VALUE });
  });

  const stateHeader = (key: string) => `[hooks.state.${JSON.stringify(key)}]`;

  test("gbrain's trust entry is gone but its markers are there: a rewrite and a removal keep the rest", () => {
    for (const run of [() => writeCodexHooks({ gbrainBin: '/opt/example/gbrain-2', ...files() }), () => removeCodexHooks(files())]) {
      writeFileSync(config, '');
      const ours = trusted();
      writeFileSync(config, text().replace(new RegExp(`${stateHeader(ours).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\ntrusted_hash = .*\\n`), ''));
      expect(Object.keys(parsed().hooks.state)).toEqual([theirs]);
      run();
      expect(parsed().hooks.state[theirs]).toEqual({ trusted_hash: 'sha256:0011' });
      expect(parsed().projects).toEqual(TRUST_VALUE);
    }
  });

  test("another entry above gbrain's, also one for the user's own SessionEnd hook: only gbrain's goes", () => {
    const mine = `${files().hooksPath}:session_end:0:0`;
    writeFileSync(files().hooksPath, JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'my-own-tool' }] }] } }));
    const ours = trusted();
    writeFileSync(config, text().replace(stateHeader(ours), () => `${stateHeader(mine)}\ntrusted_hash = "sha256:0022"\n\n${stateHeader(ours)}`));
    const before = text();
    expect(removeCodexHooks(files()).removed).toBe(true);
    expect(Object.keys(parsed().hooks.state).sort()).toEqual([mine, theirs].sort());
    expect(readFileSync(`${config}.hooks.bak`, 'utf8')).toBe(before);
  });

  test('control: with hooks.json gone, a rewrite and a removal still replace the old trust entry', () => {
    for (const run of [() => writeCodexHooks({ gbrainBin: '/opt/example/gbrain-2', ...files() }), () => removeCodexHooks(files())]) {
      writeFileSync(config, '');
      trusted();
      const old = text().match(/session_end:0:0"\]\ntrusted_hash = "([^"]+)"/)![1]!;
      rmSync(files().hooksPath);
      run();
      expect(text()).not.toContain(old);
      expect(parsed().projects).toEqual(TRUST_VALUE);
    }
  });

  test('settings it cannot separate: nothing is written, and it says why', () => {
    trusted();
    writeFileSync(config, text().replace('[hooks.state.', 'stray = true\n[hooks.state.'));
    const before = [text(), readFileSync(files().hooksPath, 'utf8')];
    const written = writeCodexHooks({ gbrainBin: '/opt/example/gbrain-2', ...files() });
    expect(written.ok).toBe(false);
    expect(written.notes.join(' ')).toContain('inside the gbrain-managed block');
    expect([text(), readFileSync(files().hooksPath, 'utf8')]).toEqual(before);
    const removed = removeCodexHooks(files());
    expect(removed.notes.join(' ')).toContain('inside the gbrain-managed block');
    expect(text()).toBe(before[0]!);
    expect(existsSync(config)).toBe(true);
  });
});
