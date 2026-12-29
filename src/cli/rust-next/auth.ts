/** `gbrain auth` on the opt-in rust-next engine: a key of its own for each agent that asks over HTTP. The keys are `http_tokens` in config.json, by their SHA-256; serve.ts reads them for every request. */
import { setCliExitVerdict, writeJsonDocument } from '../../core/cli-force-exit.ts';
import { loadConfigFileOnly, saveConfig, type GBrainConfig } from '../../core/config.ts';
import { opError } from '../../core/ops/contract.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { generateToken, hashToken } from '../../core/utils.ts';
import { ask, rustNextConfig } from './client.ts';
import { checkKnown } from './query.ts';
import { onlyTheHost, read, usage } from './sources.ts';
import type { Key } from './save.ts';

export interface HttpToken extends Pick<Key, 'name' | 'source' | 'read_only'> { sha256: string; /** `null`: nobody's. It reads and saves what isn't private, as a server on this machine that names no member. */ member: string | null }

const HELP = `Usage: gbrain auth <command>

  create <name> [--member <id>] [--source <id>] [--scopes read] [--json]
                              A key for one agent, for \`gbrain serve --http\`. It is shown once. With --member it reads and
                              saves as that member; without, only what isn't private. --source is where it saves if a call
                              names no source. With --scopes read it can't save
  list [--json]               Every key: its name, whose it is, and what it may do. Never the key itself
  revoke <name>               Take a key away. The next request with it is refused, without a new start of the server

This is the opt-in rust-next engine. It doesn't have the other commands yet.
`;

/** The entries as they stand in config.json, checked. */
export function httpTokens(config: GBrainConfig | null): HttpToken[] {
  const given = (config as { http_tokens?: unknown } | null)?.http_tokens;
  const wrong = (why: string) => opError('config_error', why, 'Correct http_tokens in config.json.');
  return ((Array.isArray(given) ? given : []) as Array<Record<string, unknown>>).map(t => {
    const { sha256, member, name, source, read_only, ...other } = t;
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw wrong('An entry of http_tokens has no SHA-256 of a key in sha256.');
    // A misspelled member or read_only would leave the key able to do something else than was meant.
    if (Object.keys(other).length > 0) throw wrong(`An entry of http_tokens has ${Object.keys(other).join(', ')}. It takes sha256, member, name, source and read_only.`);
    if (member === undefined) throw wrong('An entry of http_tokens doesn\'t say whose key it is. member is the id of a member, or null for a key that reads only what isn\'t private.');
    if ([name, source, member ?? undefined].some(v => v !== undefined && (typeof v !== 'string' || !v)) || (read_only !== undefined && typeof read_only !== 'boolean')) throw wrong('member, name and source of an entry in http_tokens are text, and read_only is true or false.');
    return t as unknown as HttpToken;
  });
}

/** Writes them, and reads them again: another program can have written the file at the same moment, and a key that was taken away must be gone. */
function keep(change: (all: HttpToken[]) => HttpToken[], isDone: (all: HttpToken[]) => boolean) {
  for (let i = 0; i < 3; i++) {
    const config = loadConfigFileOnly();
    if (!config) throw opError('config_error', 'config.json can\'t be read.', 'Correct it, then ask again.');
    saveConfig({ ...config, http_tokens: change(httpTokens(config)) } as GBrainConfig);
    if (isDone(httpTokens(loadConfigFileOnly()))) return;
  }
  throw opError('config_error', 'Another program keeps writing config.json, so nothing was changed.', 'Ask again.');
}
const mayDo = (t: HttpToken) => (t.read_only ? 'reads' : 'reads and saves');
const whose = (t: HttpToken) => t.member ?? 'nobody\'s: only what isn\'t private';

async function create(config: GBrainConfig, args: string[]) {
  const { word: name, flags, json } = read('gbrain auth create', args, ['--member', '--source', '--scopes'], ['--json'], 1);
  if (!name) throw usage('`gbrain auth create` needs a name for the key.', 'Name the agent it is for, such as `gbrain auth create claude-code`.');
  const scopes = (flags.get('--scopes') ?? 'read,write').split(/[\s,]+/).filter(Boolean).sort().join();
  if (scopes !== 'read' && scopes !== 'read,write') throw usage(`This engine has the scopes read and write, and not ${flags.get('--scopes')}.`, 'Say --scopes read for a key that can\'t save, or leave --scopes out.');
  const [member, source] = [flags.get('--member'), flags.get('--source')];
  const taken = () => usage(`There is a key ${name} already.`, `Choose another name, or take that one away with \`gbrain auth revoke ${name}\`.`);
  if (httpTokens(loadConfigFileOnly()).some(t => t.name === name)) throw taken();
  const engine = rustNextConfig(config);
  if (member !== undefined) checkKnown({ member }, await ask(engine, { op: 'knows', caller: { member } }));
  if (source !== undefined && !((await ask(engine, { op: 'sources' })).sources as Array<{ id: string }>).some(s => s.id === source)) throw opError('unknown_source', `There is no source ${source}.`, '`gbrain sources list` shows them.');
  const token = generateToken('gbrain_');
  const entry: HttpToken = { sha256: hashToken(token), member: member ?? null, name, ...(source !== undefined ? { source } : {}), ...(scopes === 'read' ? { read_only: true } : {}) };
  keep(all => {
    if (all.some(t => t.name === name && t.sha256 !== entry.sha256)) throw taken();
    return [...all.filter(t => t.sha256 !== entry.sha256), entry];
  }, all => all.some(t => t.sha256 === entry.sha256));
  if (json) { await writeJsonDocument(JSON.stringify({ name, token, member: member ?? null, source: source ?? null, scopes: scopes.split(',') })); return; }
  process.stdout.write(`${token}\n`);
  process.stderr.write(`The key ${name}. It isn't shown again. It ${mayDo(entry)}, as ${whose(entry)}.\nThe agent sends it as \`Authorization: Bearer <key>\` to /mcp of \`gbrain serve --http\`.\n`);
}

async function list(args: string[]) {
  const { json } = read('gbrain auth list', args, [], ['--json'], 0);
  const all = httpTokens(loadConfigFileOnly());
  if (json) { await writeJsonDocument(JSON.stringify({ tokens: all.map(t => ({ name: t.name ?? null, member: t.member, source: t.source ?? null, scopes: t.read_only ? ['read'] : ['read', 'write'] })) }, null, 2)); return; }
  for (const t of all) process.stdout.write(`${(t.name ?? '(no name)').padEnd(24)}  ${whose(t)}, ${mayDo(t)}${t.source ? `, saves to ${t.source}` : ''}\n`);
  if (all.length === 0) process.stdout.write('No keys yet: gbrain auth create <name>\n');
}

function revoke(args: string[]) {
  const { word: name } = read('gbrain auth revoke', args, [], [], 1);
  if (!name) throw usage('`gbrain auth revoke` needs the name of a key.', '`gbrain auth list` shows them.');
  if (!httpTokens(loadConfigFileOnly()).some(t => t.name === name)) throw usage(`There is no key ${name}.`, '`gbrain auth list` shows them.');
  keep(all => all.filter(t => t.name !== name), all => all.every(t => t.name !== name));
  process.stdout.write(`The key ${name} opens nothing any more.\n`);
}

export async function runRustNextAuth(config: GBrainConfig, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || args.some(a => a === '--help' || a === '-h')) { process.stdout.write(HELP); if (!sub) setCliExitVerdict(1); return; }
  onlyTheHost('`gbrain auth`');
  if (sub === 'create') return create(config, rest);
  if (sub === 'list') return list(rest);
  if (sub === 'revoke') return revoke(rest);
  throw rustNextRefusal(`\`gbrain auth ${sub}\``);
}
