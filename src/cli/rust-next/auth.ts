/** `gbrain auth` on the opt-in rust-next engine: a key of its own for each agent that asks over HTTP. Each stands in a file of its own in `http-keys/`, by its SHA-256, so two commands at once can't undo each other; those written by hand are `http_tokens` in config.json. serve.ts reads both for every request. */
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setCliExitVerdict, writeJsonDocument } from '../../core/cli-force-exit.ts';
import { configDir, loadConfigFileOnly, type GBrainConfig } from '../../core/config.ts';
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

/** A file for each key that `gbrain auth create` made. */
export const keysFolder = () => join(configDir(), 'http-keys');
const folder = keysFolder;
const fileOf = (name: string) => join(folder(), `${name}.json`);

function checked(t: Record<string, unknown>, where: string): HttpToken {
  const wrong = (why: string) => opError('config_error', why, `Correct ${where}.`);
  const { sha256, member, name, source, read_only, ...other } = t;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw wrong(`An entry of ${where} has no SHA-256 of a key in sha256.`);
  // A misspelled member or read_only would leave the key able to do something else than was meant.
  if (Object.keys(other).length > 0) throw wrong(`An entry of ${where} has ${Object.keys(other).join(', ')}. It takes sha256, member, name, source and read_only.`);
  if (member === undefined) throw wrong(`An entry of ${where} doesn't say whose key it is. member is the id of a member, or null for a key that reads only what isn't private.`);
  if ([name, source, member ?? undefined].some(v => v !== undefined && (typeof v !== 'string' || !v)) || (read_only !== undefined && typeof read_only !== 'boolean')) throw wrong(`member, name and source of an entry in ${where} are text, and read_only is true or false.`);
  return t as unknown as HttpToken;
}

/** Every key there is now, checked: those of `gbrain auth create`, then those in config.json. */
export function httpTokens(config: GBrainConfig | null): HttpToken[] {
  const files = existsSync(folder()) ? readdirSync(folder()).filter(f => f.endsWith('.json')).sort() : [];
  const made = files.flatMap(f => {
    let text: string;
    try { text = readFileSync(join(folder(), f), 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
    let entry: unknown;
    try { entry = JSON.parse(text); } catch { entry = {}; }
    return [checked((entry ?? {}) as Record<string, unknown>, join(folder(), f))];
  });
  const given = (config as { http_tokens?: unknown } | null)?.http_tokens;
  return [...made, ...((Array.isArray(given) ? given : []) as Array<Record<string, unknown>>).map(t => checked(t, 'http_tokens in config.json'))];
}

/** Which key it is, for the owner. It says nothing about the key itself. */
export const tokenId = (sha256: string) => sha256.slice(0, 16);

const mayDo = (t: HttpToken) => (t.read_only ? 'reads' : 'reads and saves');
const whose = (t: HttpToken) => t.member ?? 'nobody\'s: only what isn\'t private';

async function create(config: GBrainConfig, args: string[]) {
  const { word: name, flags, json } = read('gbrain auth create', args, ['--member', '--source', '--scopes'], ['--json'], 1);
  if (!name) throw usage('`gbrain auth create` needs a name for the key.', 'Name the agent it is for, such as `gbrain auth create claude-code`.');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) throw usage(`${JSON.stringify(name)} can't be the name of a key.`, 'It has up to 100 letters, digits, dots, hyphens and underscores, and starts with a letter or digit.');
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
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  const draft = join(folder(), `${entry.sha256}.new`);
  writeFileSync(draft, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
  // A link appears whole, and only if there is no key of that name.
  try { linkSync(draft, fileOf(name)); } catch (e) { throw (e as NodeJS.ErrnoException).code === 'EEXIST' ? taken() : e; } finally { rmSync(draft, { force: true }); }
  if (json) { await writeJsonDocument(JSON.stringify({ name, token, member: member ?? null, source: source ?? null, scopes: scopes.split(',') })); return; }
  process.stdout.write(`${token}\n`);
  process.stderr.write(`The key ${name}. It isn't shown again. It ${mayDo(entry)}, as ${whose(entry)}.\nThe agent sends it as \`Authorization: Bearer <key>\` to /mcp of \`gbrain serve --http\`.\n`);
}

async function list(args: string[]) {
  const { json } = read('gbrain auth list', args, [], ['--json'], 0);
  const all = httpTokens(loadConfigFileOnly());
  if (json) { await writeJsonDocument(JSON.stringify({ tokens: all.map(t => ({ id: tokenId(t.sha256), name: t.name ?? null, member: t.member, source: t.source ?? null, scopes: t.read_only ? ['read'] : ['read', 'write'] })) }, null, 2)); return; }
  for (const t of all) process.stdout.write(`${(t.name ?? '(no name)').padEnd(24)}  ${whose(t)}, ${mayDo(t)}${t.source ? `, saves to ${t.source}` : ''}\n`);
  if (all.length === 0) process.stdout.write('No keys yet: gbrain auth create <name>\n');
}

function revoke(args: string[]) {
  const { word: name } = read('gbrain auth revoke', args, [], [], 1);
  if (!name) throw usage('`gbrain auth revoke` needs the name of a key.', '`gbrain auth list` shows them.');
  const isThere = () => httpTokens(loadConfigFileOnly()).some(t => t.name === name);
  if (!isThere()) throw usage(`There is no key ${name}.`, '`gbrain auth list` shows them.');
  if (!/[/\\]/.test(name)) rmSync(fileOf(name), { force: true });
  if (isThere()) throw opError('config_error', `The key ${name} was written into config.json by hand, and still opens the brain.`, 'Take its entry out of http_tokens there.');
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
