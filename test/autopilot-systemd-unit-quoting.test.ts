/**
 * The autopilot systemd user unit runs the brain's wrapper,
 * `<GBRAIN_HOME>/.gbrain/autopilot-run.sh`. systemd splits ExecStart= on
 * whitespace (quotes group a word, systemd.syntax(7)), expands `%` specifiers
 * and `$` variables, so a brain home with a space, `%` or `$` must reach the
 * unit escaped, and every reader of the unit (ownership checks before install
 * and uninstall, --status) must read the same wrapper path back.
 */
import { describe, test, expect } from 'bun:test';
import { generateSystemdUnit } from '../src/commands/autopilot.ts';
import { unitWrapperPath } from '../src/commands/autopilot/jobs.ts';
import type { AutopilotJob } from '../src/core/autopilot-paths.ts';

/** One ExecStart= command line as systemd reads it: words split on whitespace outside quotes, `\` escapes, then `%%` → `%` and `$$` → `$`. */
function systemdArgv(value: string): string[] {
  const words: string[] = [];
  let word = '';
  let open = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (/\s/.test(c)) { if (open) { words.push(word); word = ''; open = false; } continue; }
    open = true;
    if (c === '"' || c === "'") {
      for (i++; i < value.length && value[i] !== c; i++) word += value[i] === '\\' ? value[++i] : value[i];
      continue;
    }
    word += c === '\\' ? value[++i] : c;
  }
  if (open) words.push(word);
  return words.map((w) => {
    const bare = w.replace(/%%/g, '').replace(/\$\$/g, '');
    if (bare.includes('%')) throw new Error(`systemd would expand a specifier in ${w}`);
    if (/\$[A-Za-z_{]/.test(bare)) throw new Error(`systemd would expand a variable in ${w}`);
    return w.replace(/%%/g, '%').replace(/\$\$/g, '$');
  });
}

const execStart = (unit: string) => /^ExecStart=(.+)$/m.exec(unit)![1]!;
const job = (home: string): AutopilotJob => ({
  kind: 'suffixed', suffix: '1a2b3c4d', launchdLabel: 'com.gbrain.autopilot.1a2b3c4d', systemdUnit: 'gbrain-autopilot-1a2b3c4d.service',
  startScriptPath: `${home}/start-autopilot-1a2b3c4d.sh`, cronMarker: '# gbrain-autopilot:1a2b3c4d', wrapperPath: `${home}/autopilot-run.sh`,
  logPath: `${home}/autopilot.log`, errPath: `${home}/autopilot.err`, installIdPath: `${home}/autopilot-install-id`, homeDir: home,
});

describe('autopilot systemd unit: the wrapper path survives systemd parsing', () => {
  for (const home of ['/home/alice-example/Brains/Work Notes/.gbrain', '/srv/brains/100%/.gbrain', '/srv/brains/$work/.gbrain']) {
    test(`ExecStart runs ${home}/autopilot-run.sh as one program`, () => {
      const wrapper = `${home}/autopilot-run.sh`;
      const unit = generateSystemdUnit(wrapper, job(home));
      expect(systemdArgv(execStart(unit))).toEqual([wrapper]);
      expect(unitWrapperPath(unit)).toBe(wrapper);
      const out = /^StandardOutput=append:(.+)$/m.exec(unit)![1]!;
      expect(out.replace(/%%/g, '')).not.toContain('%');
      expect(out.replace(/%%/g, '%')).toBe(`${home}/autopilot.log`);
    });
  }

  test('the default brain keeps its unit byte for byte', () => {
    const unit = generateSystemdUnit('/home/alice-example/.gbrain/autopilot-run.sh');
    expect(unit).toContain('ExecStart=/home/alice-example/.gbrain/autopilot-run.sh\n');
    expect(unit).toContain('StandardOutput=append:%h/.gbrain/autopilot.log\n');
    expect(unitWrapperPath(unit)).toBe('/home/alice-example/.gbrain/autopilot-run.sh');
  });

  test('a unit written by an earlier version still names its wrapper', () => {
    expect(unitWrapperPath('[Service]\nExecStart=/srv/brains/b2/.gbrain/autopilot-run.sh\nRestart=always\n')).toBe('/srv/brains/b2/.gbrain/autopilot-run.sh');
  });
});
