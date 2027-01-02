/**
 * gbrain creds 1password: connects one 1Password vault and keeps the saved keys in step with it (core/creds/onepassword.ts).
 *
 * The admin routes (serve-http-onepassword.ts) and the hourly schedule run these commands too, as a process of their own,
 * so `--json` is their contract. No answer has a value or the token in it.
 */
import { CredentialError } from '../core/creds/errors.ts';
import { encryptionOf, status, connect, disconnect, pick, preview, restore, sendList, sync, test, VaultChoiceError, type OnePasswordDeps, type OnePasswordRow, type OnePasswordStatus, type SendableKey } from '../core/creds/onepassword.ts';
import { serverInEnv } from '../core/creds/onepassword-server.ts';
import { ENV_VAR_NAME_RE, validateSecretValue } from '../core/creds/redact.ts';
import { FileVaultBackend, type CredentialVault } from '../core/creds/vault.ts';
import type { StdinPayload } from '../core/stdin-read.ts';

export interface OnePasswordCliRuntime {
  vault: CredentialVault;
  env: Record<string, string | undefined>;
  stdinIsTTY: boolean;
  readStdin: (example: string) => Promise<StdinPayload>;
  now: () => Date;
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  onepassword?: Pick<OnePasswordDeps, 'connect' | 'check'>;
}

export const ONEPASSWORD_HELP = `gbrain creds 1password: bring API keys in from one 1Password vault, keep them up to date, and send there the ones you pick

  connect     (--stdin | --from-env <VAR> | --token-file <path>) [--server <address>] [--vault <name or ID>]
              [--move] [--json]
                          save the token of a 1Password service account. No key comes in yet. With --token-file the
                          token stays in that file, such as a secret file of your host, and the saved one is removed.
                          --server is the address of your own 1Password Connect server, and the token is then one of
                          its access tokens. 1Password's daily limit doesn't count there. With OP_CONNECT_HOST and
                          OP_CONNECT_TOKEN set, "connect" alone is enough, and these two always go first.
                          --move goes over to another vault or 1Password account and keeps every key and every pick
  preview     [--json]    what a sync would do. Names only; no secret is read
  sync        [--json] [--vault-is-empty]
                          do it now. After the first one GBrain does it every hour by itself
  status      [--json]    how the last sync went, what was skipped and why, which keys are gone, and how many requests
                          GBrain sent 1Password in 24 hours
  test        [--json]    whether the saved token still opens the vault
  restore     <id> [--json]
                          bring back a key whose item was deleted or lost its tag (kept for 30 days)
  send        [--json]    the saved keys that could also go to 1Password, by name. Nothing is sent
  send        <id>... [--json]
                          send these keys, and from then on each change or removal of them. Only the owner picks them
  send        --stop <id>... [--json]
                          stop that. The key stays on both sides
  keep        <id> --from <gbrain|1password> [--json]
                          for a key that is different on the two sides: the one that counts
  disconnect  [--json]    forget the token and stop. Every key stays, here and in 1Password

Which items come in: an API Credential or a Password with the tag gbrain/<service>, such as gbrain/openai,
gbrain/anthropic, gbrain/gemini, gbrain/voyage, gbrain/exa or gbrain/github. gbrain/openai/work is a second key.
Cards, logins and 1Password's own tokens never go either way. GBrain changes only the keys that came from the vault, and
writes to it only the keys picked with "send". Guide: docs/guides/onepassword-sync.md

  Example: pbpaste | gbrain creds 1password connect --stdin`;

const VERBS: Readonly<Record<string, { booleans?: readonly string[]; valued?: readonly string[]; names?: 1 | 'some' }>> = {
  connect: { booleans: ['--stdin', '--move'], valued: ['--from-env', '--token-file', '--vault', '--server'] },
  test: {}, preview: {}, status: {}, disconnect: {},
  sync: { booleans: ['--vault-is-empty', '--scheduled'] },
  restore: { names: 1 }, keep: { names: 1, valued: ['--from'] }, send: { names: 'some', booleans: ['--stop'] },
};

function read(verb: string, args: readonly string[]): { flags: Map<string, string>; names: string[] } {
  const spec = VERBS[verb]!, flags = new Map<string, string>(), names: string[] = [];
  const refuse = (why: string): never => { throw new CredentialError('creds_input_invalid', ` (${why} for creds 1password ${verb})`); };
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i]!.split(/=(.*)/s) as [string, string?];
    if (!flag.startsWith('-')) { names.push(args[i]!); continue; }
    if (spec.valued?.includes(flag)) {
      const value = inline ?? args[++i];
      if (value === undefined || value === '' || value.startsWith('--')) refuse(`missing value for ${flag}`);
      flags.set(flag, value!);
    } else if (inline === undefined && ['--json', '--help', '-h', ...spec.booleans ?? []].includes(flag)) flags.set(flag, '');
    else refuse(`unknown flag ${flag}`);
  }
  // Never says which word it was: it can be a token.
  if (spec.names !== 'some' && names.length !== (spec.names ?? 0) && !flags.has('--help') && !flags.has('-h')) refuse(spec.names ? 'the name of one key is needed' : 'unexpected word; the token is never taken from the command line');
  return { flags, names };
}

const line = (row: OnePasswordRow): string => `  ${row.state.padEnd(9)}  ${(row.id ?? '-').padEnd(20)}  "${row.title}"${row.message ? `\n             ${row.message}` : ''}\n`;
const list = (rows: readonly OnePasswordRow[], none: string): string => rows.length === 0 ? `  ${none}\n` : rows.map(line).join('');
const sendLine = (key: SendableKey): string => `  ${key.picked ? 'picked' : '-     '}  ${key.id.padEnd(20)}  "${key.title}"${key.in_1password ? ' (an item in the vault has its tag)' : ''}\n`;
const NO_TAGS = 'No item has a tag for GBrain yet. Add the tag gbrain/openai (or another service) to one in 1Password.';
const untaggedText = (n: number): string => n === 0 ? '' : `${n === 1 ? '1 item has' : `${n} items have`} no tag for GBrain, so a sync leaves ${n === 1 ? 'it' : 'them'} out and doesn't open ${n === 1 ? 'it' : 'them'}.\n`;
const withdrawnText = ({ withdrawn }: OnePasswordStatus): string => withdrawn.length === 0 ? '' : `\nKeys that are gone in 1Password:\n${withdrawn.map(gone => `  ${gone.message}\n`).join('')}`;

function statusText(now: OnePasswordStatus): string {
  if (!now.connected) return `1Password isn't connected. Connect it with: gbrain creds 1password connect --stdin\n${withdrawnText(now)}`;
  const { schedule } = now;
  return `Connected to the 1Password vault "${now.vault!.name}".\n`
    + `Last sync: ${now.last_success_at ?? 'none yet'}. ${schedule.on ? `Runs every hour by itself${schedule.next_at ? `, next after ${schedule.next_at}` : ''}.` : 'Start it with: gbrain creds 1password sync'}\n`
    + (now.via?.from_env ? 'The address and the token of the Connect server come from OP_CONNECT_HOST and OP_CONNECT_TOKEN.\n' : '')
    + (now.token?.file ? `The token comes from ${now.token.file}.${now.token.problem ? ` ${now.token.problem}` : ''}\n` : '')
    + (now.last_error ? `The last try failed (${now.last_error.at}): ${now.last_error.message} ${now.last_error.what_helps}\n` : '')
    + `${now.requests.message}\n` + (now.stale ? `${now.stale}\n` : '') + (now.send.keys.length > 0 ? `These keys also go to 1Password: ${now.send.keys.join(', ')}.${now.send.message ? ` ${now.send.message}` : ''}\n` : '') + `${now.encryption.message}\n${now.last_success_at || now.items.length > 0 ? `\n${list(now.items, NO_TAGS)}` : ''}${withdrawnText(now)}`;
}

async function readToken(flags: Map<string, string>, rt: OnePasswordCliRuntime, secrets: string[], server: string | null): Promise<string> {
  const variable = flags.get('--from-env');
  let raw: string;
  if (variable !== undefined) {
    if (!ENV_VAR_NAME_RE.test(variable)) throw new CredentialError('creds_input_invalid', ' (--from-env takes the name of a variable, never the token)');
    const value = rt.env[variable];
    if (value === undefined) throw new CredentialError('creds_env_missing', '');
    raw = value;
  } else {
    if (rt.stdinIsTTY) throw new CredentialError('creds_stdin_tty', '');
    const payload = await rt.readStdin('pbpaste | gbrain creds 1password connect --stdin');
    if (!payload.ok) throw new CredentialError('creds_input_invalid', ` (${payload.message})`);
    raw = new TextDecoder().decode(payload.raw);
  }
  secrets.push(raw);
  const token = validateSecretValue(raw.trim(), variable !== undefined ? 'env' : 'stdin', 'token');
  secrets.push(token);
  if (server === null && !token.startsWith('ops_')) throw new CredentialError('onepassword_token_invalid', ' (a service account token begins with ops_; for the access token of a Connect server, add --server <address>)');
  return token;
}

/** `fail` prints an error the way every `creds` command does. */
export async function runOnePassword(args: string[], rt: OnePasswordCliRuntime, fail: (error: unknown, opts: { command: string; json: boolean; secrets: readonly string[]; extra?: Record<string, unknown> }) => number): Promise<number> {
  const [verb = '', ...rest] = args, json = args.includes('--json'), secrets: string[] = [];
  if (verb === '' || verb === 'help' || verb === '--help' || verb === '-h') { rt.stdout(`${ONEPASSWORD_HELP}\n`); return 0; }
  try {
    if (!Object.hasOwn(VERBS, verb)) throw new CredentialError('creds_input_invalid', ` (creds 1password has the commands ${Object.keys(VERBS).join(', ')})`);
    const { flags, names } = read(verb, rest);
    if (flags.has('--help') || flags.has('-h')) { rt.stdout(`${ONEPASSWORD_HELP}\n`); return 0; }
    if (!(rt.vault instanceof FileVaultBackend)) throw new CredentialError('creds_internal', ' (this vault doesn\'t work with 1Password)');
    const deps: OnePasswordDeps = { ...rt.onepassword, vault: rt.vault, env: rt.env, now: () => rt.now().getTime() };
    const say = (answer: Record<string, unknown>, text: string): number => { rt.stdout(json ? `${JSON.stringify({ ok: true, ...answer }, null, 2)}\n` : text); return 0; };

    if (verb === 'connect') {
      const ways = ['--stdin', '--from-env', '--token-file'].filter(flag => flags.has(flag)).length, own = serverInEnv(rt.env), takesEnv = ways === 0 && own !== null && !flags.has('--server');
      if (ways !== 1 && !takesEnv) throw new CredentialError('creds_input_invalid', ' (pass the token with exactly one of --stdin, --from-env <VAR> or --token-file <path>, or set OP_CONNECT_HOST and OP_CONNECT_TOKEN for a Connect server)');
      const server = takesEnv ? own!.server : flags.get('--server') ?? null;
      if (takesEnv) secrets.push(own!.token);
      const file = flags.get('--token-file') ?? null, encryption = await encryptionOf(rt.vault, file);
      // Before the token is read, so that whoever pastes it knows.
      if (!encryption.on) rt.stderr(`${encryption.message}\n`);
      const { removed_saved_token, started, ...done } = await connect(deps, takesEnv ? own!.token : file === null ? await readToken(flags, rt, secrets, server) : { file }, flags.get('--vault'), flags.has('--move'), server);
      let next: Awaited<ReturnType<typeof preview>> | null = null, problem: string | null = null;
      try { next = await preview(deps); } catch (error) { problem = error instanceof CredentialError ? `${error.problem} ${error.fix}` : 'The list couldn\'t be read just now.'; } // silent-read-ok: the connection is saved; the answer says that the list is missing
      const { via } = await status(deps), elsewhere = via?.from_env && !takesEnv ? 'OP_CONNECT_HOST and OP_CONNECT_TOKEN are set here too, and GBrain asks that Connect server first. ' : '';
      return say({ status: 'connected', ...done, via, token: { from: file === null ? 'saved' : 'file', file, problem: null }, removed_saved_token, encryption, items: next?.items ?? null, counts: next?.counts ?? null, untagged: next?.untagged ?? null, preview_problem: problem },
        `Connected to the 1Password vault "${done.vault.name}"${done.server ? ` through your Connect server at ${done.server}` : ''}. ${elsewhere}${file === null ? '' : `GBrain reads the token from ${file} each time and saves no copy of it. ${removed_saved_token ? 'The one it had saved is removed from its file with the keys. Copies and backups of that file from before still have it. ' : ''}`}${done.moved ? 'Every key from the vault before stays in use, and so does what you picked to send.' : done.replaced ? 'Every key stays as it was.' : 'No key has come in yet.'} ${problem ?? `A sync would do this:\n${list(next!.items, NO_TAGS)}${untaggedText(next!.untagged)}`}\n${started ? 'It goes on by itself every hour. To do it now: gbrain creds 1password sync' : 'Start it with: gbrain creds 1password sync'}\n`);
    }
    if (verb === 'test') {
      const works = await test(deps);
      return say({ status: 'works', ...works }, `The token opens the vault "${works.vault.name}" (${works.items_in_vault} items).\n`);
    }
    if (verb === 'preview') {
      const seen = await preview(deps), encryption = await encryptionOf(rt.vault);
      return say({ status: 'preview', ...seen, encryption }, `${encryption.message}\n\nA sync with the vault "${seen.vault.name}" would do this:\n${list(seen.items, NO_TAGS)}${untaggedText(seen.untagged)}`);
    }
    if (verb === 'send' && names.length === 0) {
      if (flags.has('--stop')) throw new CredentialError('creds_input_invalid', ' (name the keys that should stop going to 1Password)');
      const found = await sendList(deps);
      return say({ status: 'can_send', ...found }, `These saved keys can also go to the vault "${found.vault.name}". Nothing goes until you pick it:\n${found.keys.map(sendLine).join('') || '  None.\n'}To pick some: gbrain creds 1password send <id>...\n`);
    }
    if (verb === 'send' && flags.has('--stop')) {
      const stopped = await pick(deps, names, false);
      return say({ status: 'stopped', stopped, ...await status(deps) }, `No longer sent to 1Password: ${stopped.join(', ')}. Nothing was removed, here or there. A key you had set in GBrain is your own again: what happens to its item no longer matters. One that came from 1Password goes on following its item.\n`);
    }
    if (verb === 'send' || verb === 'keep') {
      const from = flags.get('--from');
      if (verb === 'keep' && from !== 'gbrain' && from !== '1password') throw new CredentialError('creds_input_invalid', ' (--from takes gbrain or 1password: the side whose key counts)');
      if (verb === 'send') await pick(deps, names, true);
      await sync(deps, verb === 'keep' ? { keep: { id: names[0]!.trim().toLowerCase(), from: from as 'gbrain' | '1password' } } : {});
      const now = await status(deps);
      return say({ status: 'synced', ...now }, `Synced with the vault "${now.vault?.name}".\n${list(now.items, NO_TAGS)}${withdrawnText(now)}`);
    }
    if (verb === 'sync') {
      const rows = await sync(deps, { vaultIsEmpty: flags.has('--vault-is-empty'), scheduled: flags.has('--scheduled') });
      if (rows === null) return say({ status: 'not_due' }, 'No sync is due yet.\n');
      const now = await status(deps);
      return say({ status: 'synced', ...now }, `Synced with the vault "${now.vault?.name}".\n${list(rows, NO_TAGS)}${withdrawnText(now)}`);
    }
    if (verb === 'restore') {
      const { id } = await restore(deps, names[0]!);
      return say({ status: 'restored', id }, `${id} is back. It is your own key now: the sync leaves it alone.\n`);
    }
    if (verb === 'disconnect') {
      const { kept } = await disconnect(deps);
      return say({ status: 'disconnected', kept }, `1Password is disconnected, and GBrain has forgotten the token. ${kept.length > 0 ? `These keys stay as they are: ${kept.join(', ')}.` : 'No key had come from it.'} To end the token itself, delete the service account in 1Password, or the access token if you have a Connect server.\n`);
    }
    const now = await status(deps);
    return say({ status: now.connected ? 'connected' : 'not_connected', ...now }, statusText(now));
  } catch (error) {
    const vaults = error instanceof VaultChoiceError ? error.vaults : null;
    if (vaults && !json) rt.stderr(`The token opens: ${vaults.map(v => `"${v.name}" (${v.id})`).join(', ')}\n`);
    return fail(error, { command: 'creds 1password', json, secrets, ...(vaults ? { extra: { vaults } } : {}) });
  }
}
