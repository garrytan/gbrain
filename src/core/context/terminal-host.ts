/**
 * What opened the terminal a harness runs in, by the programs above it. Only a program GBrain knows as one a person types
 * into counts: any other can type into a terminal it opened itself, for whoever feeds it (a chat bridge, a job).
 */
import type { AncestorProcess } from './session-speaker.ts';

const base = (arg: string): string => arg.split('/').pop() ?? '';

/** Programs that only pass the terminal of the one above them on. */
const SHELL = /^-?((ba|da|z|fi|k|c|tc)?sh|nu|pwsh)$/;
const PASSES_ON = /^-?(login|sudo|su|doas|env|nice|time|caffeinate|direnv|mise|op|doppler|nix)$/;
/** They keep a terminal open while nobody looks at it. */
const MULTIPLEXER = /^(tmux|screen)\b/i;
const SCRIPT_RUNTIME = /^(node(js)?|bun|deno|python[\d.]*|ruby|perl|php|java|expect|script|unbuffer|socat|ttyd)$/i;
/** Terminals that run in such a runtime themselves: the VS Code server's, JetBrains', and two written in Python. */
const RUNTIME_TERMINAL = /--type=ptyHost\b|\bcom\.intellij\.|\/(terminator|guake)(\s|$)/;
/** A macOS app: `ps` cuts a path with spaces, so it's looked for in the whole line. iTerm keeps its shells in a server of its own. */
const MAC_APP = /^\/.*\.app\/Contents\/|\/iTermServer-/;
/** A login from another machine or at the console, and a shell Windows opened in WSL. */
const LOGIN = /^(sshd|sshd-session|mosh-server|dropbear|telnetd|etterminal|tailscaled|agetty|getty)$/;
const TERMINALS = new Set(('gnome-terminal gnome-terminal-server gnome-terminal- kgx gnome-console ptyxis ptyxis-agent konsole yakuake xterm uxterm lxterm urxvt urxvtd rxvt st foot footclient alacritty kitty '
  + 'wezterm wezterm-gui wezterm-mux-server ghostty terminator guake tilix tilda terminology xfce4-terminal mate-terminal lxterminal qterminal deepin-terminal cool-retro-term blackbox blackbox-terminal '
  + 'tabby hyper warp warp-terminal rio contour waveterm sakura roxterm termite mlterm x-terminal-emulator '
  + 'code code-insiders codium vscodium cursor windsurf zed zed-editor emacs vim nvim gvim kate dolphin '
  + 'idea pycharm webstorm goland clion rider rubymine phpstorm datagrip rustrover studio fleet').split(' '));

/** `typed`: a person can be typing in it. `multiplexer`: one can when somebody is attached. `script`: a script opened it. `unknown`: GBrain can't tell. */
export function terminalHost(above: readonly AncestorProcess[]): 'typed' | 'multiplexer' | 'script' | 'unknown' {
  let shell = false, login = false;
  for (const { pid, args, entered } of above) {
    const program = args[0] ?? '';
    // sshd writes its title over its arguments: `sshd: alice@pts/0`.
    const name = /^sshd(-session)?:/.test(program) ? 'sshd' : base(program);
    if (MULTIPLEXER.test(name)) return 'multiplexer';
    if (LOGIN.test(name) || (program === '/init' && pid !== 1)) return 'typed';
    // The first process of a container isn't above one that was started in it from outside, as `docker exec -it` does.
    if (entered) return shell ? 'typed' : 'unknown';
    if (SHELL.test(name) || PASSES_ON.test(name)) {
      shell ||= SHELL.test(name);
      login ||= name === 'login';
      continue;
    }
    // Below the init process stands a login at the console, or what is left of a program that has ended.
    if (pid === 1) return login ? 'typed' : 'unknown';
    const line = args.join(' ');
    if (SCRIPT_RUNTIME.test(name)) return RUNTIME_TERMINAL.test(line) ? 'typed' : 'script';
    return TERMINALS.has(name.toLowerCase()) || MAC_APP.test(line) ? 'typed' : 'unknown';
  }
  return shell ? 'typed' : 'unknown';
}
