/**
 * gbrain creds run: starts a program with saved keys in its environment, so that an agent or a script needs no key of its
 * own and never asks 1Password for one. Only on this computer: no web call and no MCP tool starts it.
 *
 * Everything after `--` is the program's: its words, its output, its exit code and its signals. GBrain writes to stderr only
 * when the program doesn't start, and it never starts with a variable missing or empty.
 */
import { constants as osConstants } from 'node:os';
import { isProviderKeyId, savedKeyId, ALL_SAVED_KEY_PROVIDERS } from '../core/ai/saved-provider-keys.ts';
import { setCliExitSignal } from '../core/cli-force-exit.ts';
import { callerEnv, hasControllingTerminal } from '../core/cli-preflight.ts';
import { CredentialError } from '../core/creds/errors.ts';
import { CONNECTION_ID, isKeyAlone, neverGiven, tagOf, VALID_ACCOUNT } from '../core/creds/onepassword.ts';
import { computeCredentialReadiness, ENV_VAR_NAME_RE, PROVIDER_SLUG_RE, splitCredentialId } from '../core/creds/redact.ts';
import { credentialId, FileVaultBackend, redactEntry, type CredentialVault } from '../core/creds/vault.ts';
import { looksLikeKey } from '../core/custody/typed-key.ts';
import { registerSignalOwner } from '../core/process-cleanup.ts';
import { shellQuote } from '../core/shell-quote.ts';
import { spawn } from '../core/spawn.ts';

export const RUN_HELP = `gbrain creds run: start a program with saved keys in its environment

  gbrain creds run --env <NAME>=<saved key> [--env ...] -- <command> [arguments]

  The program gets each key in the variable you name. "openai" means openai:default; gbrain creds list shows them all.
  Its output, exit code and signals are its own. Nothing is asked from 1Password: GBrain uses the keys it has saved.
  If a key is missing or switched off, the program doesn't start. Sign-ins, website logins and 1Password's own tokens are
  never given. The program can read and print the key, so use this for programs that need one, never with env or printenv.

  Example: gbrain creds run --env OPENAI_API_KEY=openai -- python summarize.py`;

const usage = (what: string) => new CredentialError('creds_input_invalid', ` (${what}; usage: gbrain creds run --env <NAME>=<saved key> -- <command>)`);

interface RunArgs { wanted: Array<{ name: string; id: string }>; program: string[] }

function parse(args: readonly string[]): RunArgs | 'help' {
  const end = args.indexOf('--'), own = end < 0 ? args : args.slice(0, end), program = end < 0 ? [] : args.slice(end + 1);
  if (own.includes('--help') || own.includes('-h')) return 'help';
  const wanted = new Map<string, string>();
  for (let i = 0; i < own.length; i++) {
    const inline = own[i]!.startsWith('--env=');
    if (own[i] !== '--env' && !inline) throw usage(end < 0 ? 'the command goes after --' : 'before -- there is only --env'); // the word itself can be a key
    const given = inline ? own[i]!.slice('--env='.length) : own[++i] ?? '', at = given.indexOf('='), name = given.slice(0, Math.max(at, 0)), asked = given.slice(at + 1);
    if (!ENV_VAR_NAME_RE.test(name) || looksLikeKey(name)) throw usage('--env takes the name of a variable, then = and the name of a saved key');
    if (wanted.has(name)) throw usage(`${name} is given twice`);
    const { provider, account } = splitCredentialId(asked.includes(':') ? asked : savedKeyId(asked)), id = credentialId(provider, account);
    if (!PROVIDER_SLUG_RE.test(provider) || !account.trim() || looksLikeKey(asked)) {
      throw usage(`after ${name}= comes the name of a saved key, such as openai or stripe:default. What was there isn't shown, because it can be a key`);
    }
    wanted.set(name, id);
  }
  if (wanted.size === 0) throw usage('say with --env which key the program needs');
  if (!program[0]) throw usage('the command goes after --');
  return { wanted: [...wanted].map(([name, id]) => ({ name, id })), program };
}

const NOT_A_KEY = 'GBrain gives a program only saved API keys. Sign-ins, website logins, and the keys and tokens that open 1Password or GBrain\'s own store stay here. `gbrain creds list` shows what is saved.';

async function keyFor(vault: CredentialVault, id: string, now: number): Promise<string> {
  const { provider, account } = splitCredentialId(id), refuse = (why: string, fix: string) => new CredentialError('creds_key_refused', ` ${id}: ${why}`, undefined, fix);
  if (neverGiven(provider)) throw refuse('it isn\'t an API key', NOT_A_KEY);
  const entry = await vault.get(id);
  const setIt = `gbrain creds set ${provider}${account === 'default' ? '' : ` --account ${shellQuote(account)}`}`;
  if (!entry) {
    const all = vault instanceof FileVaultBackend ? await vault.all() : {}, gone = Object.values(all).some(e => e.meta.onepassword_removed?.id === id && e.meta.onepassword_removed.because !== 'replaced');
    throw new CredentialError('creds_key_missing', ` ${id}`, undefined, !VALID_ACCOUNT.test(account) ? '`gbrain creds list` shows the names of the saved keys.' : gone
      ? `It went out of use because its item in 1Password is gone or has another tag. The owner can bring it back with \`gbrain creds 1password restore ${id}\`.`
      : all[CONNECTION_ID] ? `Give its item in 1Password the tag ${tagOf(id)} and run \`gbrain creds 1password sync\`, or pipe the key into \`${setIt} --stdin\`.` : `Pipe the key into \`${setIt} --stdin\`.`);
  }
  if (!isKeyAlone(entry)) throw refuse('it isn\'t an API key', NOT_A_KEY);
  if (computeCredentialReadiness(redactEntry(entry), now) === 'expired') throw refuse('it has expired', `Pipe a new key into \`${setIt} --replace --stdin\`.`);
  if (isProviderKeyId(id) && !entry.meta.use_allowed_at) {
    throw refuse('its owner hasn\'t switched it on, or switched it off', `Ask the owner. They switch it on with \`gbrain creds use ${ALL_SAVED_KEY_PROVIDERS.find(p => p.provider === provider)!.provider} on\`, and GBrain may then use it too.`);
  }
  return entry.secret.token!;
}

export interface CredsRunRuntime { vault: CredentialVault; env: Record<string, string | undefined>; now: () => Date; stdout: (chunk: string) => void; stderr: (chunk: string) => void }

export async function runWithKeys(args: string[], rt: CredsRunRuntime, failed: (error: unknown, opts: { command: string; json: boolean; secrets: readonly string[] }) => number): Promise<number> {
  const secrets: string[] = [];
  try {
    const parsed = parse(args);
    if (parsed === 'help') { rt.stdout(`${RUN_HELP}\n`); return 0; }
    const env: Record<string, string | undefined> = { ...(callerEnv() ?? rt.env) };
    for (const { name, id } of parsed.wanted) {
      const key = await keyFor(rt.vault, id, rt.now().getTime());
      secrets.push(key);
      env[name] = key;
    }
    return await start(parsed.program, env, rt.stderr);
  } catch (error) {
    return failed(error, { command: 'creds run', json: false, secrets });
  }
}

function start([command, ...args]: string[], env: Record<string, string | undefined>, stderr: (chunk: string) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command!, args, { env: env as NodeJS.ProcessEnv, stdio: 'inherit' });
    const pass = (signal: NodeJS.Signals) => { child.kill(signal); };
    // A terminal sends these two to the program itself, so a second one from here could end it before it has cleaned up.
    const typed = hasControllingTerminal() ? () => {} : pass;
    const release = registerSignalOwner('creds run', pass, ['SIGTERM', 'SIGHUP']);
    process.on('SIGINT', typed); process.on('SIGQUIT', typed);
    const end = () => { release(); process.off('SIGINT', typed); process.off('SIGQUIT', typed); };
    child.once('error', (error: NodeJS.ErrnoException) => {
      end();
      if (error.code !== 'ENOENT' && error.code !== 'EACCES') { reject(error); return; }
      stderr(`gbrain creds run: ${error.code === 'ENOENT' ? 'command not found' : 'this command can\'t be started'}: ${command}\n`);
      resolve(error.code === 'ENOENT' ? 127 : 126);
    });
    child.once('exit', (code, signal) => {
      end();
      if (signal && ENDS_THE_SAME.has(signal)) setCliExitSignal(signal);
      resolve(signal ? 128 + (osConstants.signals[signal] ?? 1) : code ?? 1);
    });
  });
}

/** After these GBrain ends by the same signal, so that a shell stops its script as it would without GBrain. */
const ENDS_THE_SAME: ReadonlySet<NodeJS.Signals> = new Set(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGKILL']);
