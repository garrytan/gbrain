/**
 * gbrain services: GBrain Connect's owner commands, and `serve`, the stdio
 * server an agent's own configuration starts. Keys and logins live in the
 * credential vault; this command never prints one.
 */
import { parseArgs } from 'node:util';
import { usageError, writeCliError } from '../cli/cli-error.ts';
import { loadMounts } from '../core/brain-registry.ts';
import { setCliExitVerdict, writeJsonDocument } from '../core/cli-force-exit.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { gbrainPath } from '../core/config.ts';
import { openBrowser, sniffHeadless } from '../core/creds/redirect.ts';
import { OAUTH_MANAGED_PROVIDERS } from '../core/creds/redact.ts';
import { FileVaultBackend } from '../core/creds/vault.ts';
import { ownerWriteAgentMarker, promptLineStderr, promptYesNo } from '../core/interaction.ts';
import { opError } from '../core/ops/contract.ts';
import { readStdinPayload } from '../core/stdin-read.ts';
import { assertAccount, checkChange, editRules, InputError, readRules, slotOf, type Principal, type ServiceRules } from '../service-connect/grants.ts';
import { assertSwitchedOn, login, logout, saveKey, type LoginOptions } from '../service-connect/login.ts';
import { serveServices } from '../service-connect/main.ts';
import { ownerRefusal } from '../service-connect/refusal.ts';
import { withoutSecret, withService } from '../service-connect/runtime.ts';
import { clearWrite, lostWrites } from '../service-connect/writes.ts';

const HELP = `gbrain services: connect a service once, then choose which agents may use it

  gbrain services add <service> --url <https address>       Approve a service's MCP address
  gbrain services login <service> --account <name>          Log in with OAuth and save the login in the vault
      [--scope "<scopes>"] [--client-id <id>] [--paste]
  gbrain services tools <service> --account <name>          Show the service's tools and which ones only read
  gbrain services allow <service> --account <name> --client <agent> [--tools <a,b>] [--writes <c,d>]
                                                            Set exactly which tools one agent may use:
                                                            --tools to read, --writes to change data
  gbrain services deny <service> --client <agent>           Remove that agent's rule
  gbrain services logout <service> --account <name>         Delete the login here and end it at the service
  gbrain services remove <service>                          Remove the service and every rule for it
  gbrain services list                                      Show services, logins and rules
  gbrain services writes                                    Show changes whose result nobody knows
  gbrain services clear-write <id>                          Allow that tool again, after you checked the service
  gbrain services serve --client <agent>                    The MCP server an agent starts for itself

Not switched on yet: this version refuses login until GBrain can encrypt what it saves. The owner of
this computer can accept saving it without encryption, and take that back with --off:
  gbrain services allow-unencrypted [--off]                 Asks in a terminal only; --yes doesn't work

For a service that uses a key instead of a login, pipe the key in:
  gbrain services login <service> --account <name> --key-stdin --yes

Options
  --brain <id>   Which brain the rule belongs to. Needed when this computer has more than one.
  --user <name>  Which person the rule belongs to (default: owner, the account this runs under).
  --yes          Skip the question. add, login, allow and clear-write ask first.
  --json         Machine-readable output

An agent may only change data with a tool you named in --writes. Such a change is sent once. If its
answer is lost, no agent may use that tool until you ran clear-write. Removing a rule, a key or a login works at the agent's next call.
--client is a label from the agent's own configuration. It keeps agents apart by mistake, not a
hostile program that runs under your account.
`;

const OPTIONS = {
  url: { type: 'string' }, account: { type: 'string' }, client: { type: 'string' }, tools: { type: 'string' }, writes: { type: 'string' }, user: { type: 'string' },
  scope: { type: 'string' }, 'client-id': { type: 'string' }, paste: { type: 'boolean' }, 'key-stdin': { type: 'boolean' }, yes: { type: 'boolean' }, off: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
} as const;
type Values = ReturnType<typeof parse>['values'];
const parse = (args: string[]) => parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });

const ALLOWED: Record<string, { usage: string; needs: Array<keyof Values>; may: Array<keyof Values> }> = {
  add: { usage: '<service> --url <https address>', needs: ['url'], may: ['yes'] },
  login: { usage: '<service> --account <name> [--key-stdin]', needs: ['account'], may: ['scope', 'client-id', 'paste', 'key-stdin', 'yes'] },
  tools: { usage: '<service> --account <name>', needs: ['account'], may: [] },
  allow: { usage: '<service> --account <name> --client <agent> [--tools <a,b>] [--writes <c,d>]', needs: ['account', 'client'], may: ['tools', 'writes', 'user', 'yes'] },
  deny: { usage: '<service> --client <agent>', needs: ['client'], may: ['user'] },
  logout: { usage: '<service> --account <name>', needs: ['account'], may: [] },
  remove: { usage: '<service>', needs: [], may: [] },
  list: { usage: '', needs: [], may: [] },
  writes: { usage: '', needs: [], may: [] },
  'clear-write': { usage: '<id>', needs: [], may: ['yes'] },
  'allow-unencrypted': { usage: '[--off]', needs: [], may: ['off'] },
  serve: { usage: '--client <agent>', needs: ['client'], may: ['user'] },
};

/** The brain a rule belongs to: named, or the only one. A folder or an environment variable never picks it, because the agent controls both; that includes GBRAIN_MOUNTS_PATH. */
function brainFor(): string {
  const named = getCliOptions().brain;
  const mounts = loadMounts(gbrainPath('mounts.json')).filter(m => m.enabled !== false);
  if (!named && mounts.length === 0) return 'host';
  if (named === 'host' || mounts.some(m => m.id === named)) return named!;
  const known = ['host', ...mounts.map(m => m.id)].join(', ');
  throw ownerRefusal('service_brain_unclear', named ? `There is no brain named ${named} here.` : 'This computer has more than one brain.', `Name one with --brain. Known brains: ${known}.`);
}

/** The rules file is private to one OS account, so its owner needs no name. The account's name isn't used: it comes from the environment, which differs between agents. */
const principal = (v: Values): Principal => ({ user: v.user ?? 'owner', brain: brainFor(), client: v.client! });

function urlOf(rules: ServiceRules, name: string): string {
  const service = rules.services.find(s => s.name === name);
  if (!service) throw usageError(`There is no service named ${name}.`, `Add it first: gbrain services add ${name} --url <https address>`);
  return service.url;
}

/** Everything that gives access is the owner's decision: asked at a terminal, or approved with --yes. */
async function confirmed(question: string, v: Values): Promise<void> {
  if (v.yes) return;
  if (process.stdin.isTTY && await promptYesNo(`${question} [y/N] `)) return;
  const argv = ['gbrain', ...process.argv.slice(2), '--yes'];
  throw opError('confirmation_required', `Nothing was changed. ${question}`, 'Ask the owner, then run it again with --yes.', {
    fix: { argv, consent: ['credentials'], actor: 'agent', why: 'This gives an agent access to an outside service.', user_message: question, verify: { argv: ['gbrain', 'services', 'list', '--json'] }, requires_exclusive: false },
  });
}

/** Only a person at this computer's terminal can accept this: there is no --yes, and no variable makes up for an agent's marker. */
async function acceptedByOwner(): Promise<boolean> {
  if (ownerWriteAgentMarker() || !process.stdin.isTTY || !process.stderr.isTTY) {
    throw ownerRefusal('confirmation_required', 'Nothing was changed. Only the owner of this computer can allow this, by answering in a terminal here.',
      'Ask the owner to run this in a terminal on this computer, not through an agent.', ['gbrain', 'services', 'allow-unencrypted']);
  }
  return promptYesNo("GBrain will save logins and keys for services on this computer without encryption, so anyone who can read this account's files or a copy of them can use those services. Allow that? [y/N] ", { output: process.stderr });
}

/** A key arrives through a pipe only, so it is never in a command line or on the screen. */
async function pipedKey(): Promise<string> {
  const how = 'printf \'%s\' "$SERVICE_KEY" | gbrain services login <service> --account <name> --key-stdin --yes';
  if (process.stdin.isTTY) throw usageError('--key-stdin reads the key from a pipe.', how);
  const read = await readStdinPayload(how, { credential: true });
  if (!read.ok) throw usageError(`The key could not be read: ${read.message}`, how);
  const key = read.text.replace(/\r?\n$/, '');
  if (!/^[\x21-\x7e]+$/.test(key)) throw usageError('The key is empty or has a space, a line break or an unusual character in it.', how);
  return key;
}

async function signIn(url: URL, answer: Parameters<LoginOptions['signIn']>[1], paste: boolean): Promise<string> {
  process.stderr.write(`Sign in at ${url.host}:\n\n  ${url.href}\n\n`);
  if (answer.codeGoesTo !== url.host) process.stderr.write(`The login itself goes to ${answer.codeGoesTo}. Stop if ${url.host} belongs to someone else.\n\n`);
  if (!paste && !sniffHeadless()) {
    openBrowser(url.href);
    process.stderr.write('Waiting for your browser...\n');
    return answer.code;
  }
  if (!process.stdin.isTTY) return answer.code;
  const pasted = await promptLineStderr('After you approve, the browser shows a page that does not load. Paste its full address here: ', { timeoutMs: 600_000 });
  return answer.pasted(pasted ?? '');
}

/** Text from a service, without characters that hide or reorder what the owner reads. */
const visible = (text: string) => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '\ufffd');

async function savedLogins(vault: FileVaultBackend): Promise<string[]> {
  const entries = await Promise.all((await vault.list()).map(c => vault.get(c.id)));
  return entries.flatMap(e => (e?.meta.service_login ? [e.id] : []));
}

async function listing() {
  const rules = readRules();
  const saved = await new FileVaultBackend().list();
  return {
    ...(rules.unencrypted_logins_allowed_at ? { unencrypted_logins_allowed_at: rules.unencrypted_logins_allowed_at } : {}),
    services: rules.services.map(s => ({
      ...s,
      accounts: saved.filter(c => c.provider === s.name).map(c => ({ account: c.account, kind: c.kind, ...(c.expiry ? { expiry: c.expiry } : {}), ...(c.scopes ? { scopes: c.scopes } : {}), renews: c.refreshable === true })),
    })),
    grants: rules.grants,
  };
}

/** Runs one subcommand and returns its document and its plain lines. */
async function run(sub: string, name: string, v: Values): Promise<{ doc: object; lines: string[] }> {
  const vault = new FileVaultBackend();
  switch (sub) {
    case 'add': {
      if (Object.hasOwn(OAUTH_MANAGED_PROVIDERS, name)) throw usageError(`${name} has its own connection in GBrain.`, `Use ${OAUTH_MANAGED_PROVIDERS[name]}.`);
      const before = readRules().services.find(s => s.name === name);
      if (before && before.url !== v.url) throw usageError(`${name} already has the address ${before.url}.`, `Remove it first with gbrain services remove ${name}, or use another name.`);
      if (!before) {
        const add = (r: ServiceRules) => { r.services.push({ name, url: v.url! }); };
        checkChange(add);
        await confirmed(`Approve ${v.url} as the address of ${name}?`, v);
        await editRules(add);
      }
      return { doc: { service: { name, url: v.url } }, lines: [`${name} is approved at ${v.url}.`, `Next: gbrain services login ${name} --account <name>`] };
    }
    case 'login': {
      assertAccount(v.account!);
      const url = urlOf(readRules(), name);
      assertSwitchedOn({ name, url, account: v.account! });
      if (v['key-stdin']) {
        await confirmed(`Save a key for ${name}, account ${v.account}, that GBrain sends to ${url}?`, v);
        const saved = await saveKey(vault, { name, url, account: v.account! }, await pipedKey());
        return { doc: { credential: saved.id, renews: false }, lines: [`Saved the key for ${name}, account ${v.account}. It goes only to ${url}.`] };
      }
      await confirmed(`Log in to ${name} at ${url} and save the login for ${v.account}?`, v);
      const entry = await login(vault, { name, url, account: v.account! }, { scope: v.scope, clientId: v['client-id'], signIn: (page, answer) => signIn(page, answer, v.paste === true) });
      const scopes = entry.meta.scopes ?? [];
      return {
        doc: { credential: entry.id, scopes, renews: entry.secret.refresh_token !== undefined },
        lines: [`Logged in to ${name} as ${v.account}.`, `Permissions the service gave: ${visible(scopes.join(', ')) || 'it did not say'}.`,
          ...(entry.secret.refresh_token ? [] : ['The service gave no way to renew this login, so you will have to log in again when it runs out.'])],
      };
    }
    case 'tools': {
      assertAccount(v.account!);
      const tools = await withService(vault, { name, url: urlOf(readRules(), name), account: v.account! }, async (_client, found, secret) => withoutSecret(found.map(t => ({ name: t.name, read_only: t.annotations?.readOnlyHint === true })), secret));
      return { doc: { tools }, lines: tools.map(t => `${t.read_only ? 'reads  ' : 'changes'}  ${visible(t.name)}`) };
    }
    case 'allow': {
      assertAccount(v.account!);
      const names = (list = '') => [...new Set(list.split(',').map(t => t.trim()).filter(Boolean))];
      const tools = names(v.tools);
      const writes = names(v.writes);
      if (tools.length + writes.length === 0) throw usageError('Neither --tools nor --writes names a tool.', `See the tools with gbrain services tools ${name} --account ${v.account}.`);
      urlOf(readRules(), name);
      const grant = { ...principal(v), service: name, account: v.account!, tools, ...(writes.length ? { writes } : {}) };
      const allow = (r: ServiceRules) => { r.grants = [...r.grants.filter(g => slotOf(g) !== slotOf(grant)), grant]; };
      checkChange(allow);
      const may = [...(tools.length ? [`read ${tools.join(', ')}`] : []), ...(writes.length ? [`CHANGE DATA with ${writes.join(', ')}`] : [])].join(' and ');
      await confirmed(`Let ${grant.client} ${may} in ${name}, account ${grant.account}, for ${grant.user} on brain ${grant.brain}?`, v);
      await editRules(allow);
      return { doc: { grant }, lines: [`In ${name}, ${grant.client} may now ${may}, and nothing else.`] };
    }
    case 'deny': {
      const slot = slotOf({ ...principal(v), service: name });
      let removed = false;
      await editRules(r => {
        const kept = r.grants.filter(g => slotOf(g) !== slot);
        removed = kept.length < r.grants.length;
        r.grants = kept;
      });
      return { doc: { removed }, lines: [removed ? `${v.client} may no longer use ${name}.` : `${v.client} had no rule for ${name}.`] };
    }
    case 'logout': {
      const { removed, ended } = await logout(vault, name, v.account!);
      return {
        doc: { removed, ended_at_service: ended },
        lines: [!removed ? `There is no key or login for ${name}, account ${v.account}.`
          : ended ? `Logged out of ${name}. The service confirmed it.`
            : `The login is deleted here, but ${name} did not confirm that it ended. Check the connected apps in your account there.`],
      };
    }
    case 'remove': {
      let removed = 0;
      await editRules(r => {
        removed = r.grants.filter(g => g.service === name).length;
        r.services = r.services.filter(s => s.name !== name);
        r.grants = r.grants.filter(g => g.service !== name);
      });
      const left = (await vault.list({ provider: name })).map(c => c.id);
      return { doc: { removed_rules: removed, saved_logins: left }, lines: [`${name} and ${removed} rule(s) are removed.`, ...(left.length ? [`Still saved in the vault: ${left.join(', ')}`] : [])] };
    }
    case 'writes': {
      const writes = lostWrites();
      return { doc: { writes: writes.map(({ id, note, path }) => ({ id, ...(note ?? { unreadable: path }) })) }, lines: writes.length === 0 ? ['Every change has a known result.'] : [
        'Nobody knows whether these changes happened. Check each one in its service, then allow the tool again:',
        ...writes.map(w => `  ${w.note ? `${w.note.at}  ${w.note.service}__${w.note.tool}  account ${w.note.account}, by ${w.note.client}` : `unreadable note ${w.path}`}  gbrain services clear-write ${w.id}`),
      ] };
    }
    case 'clear-write': {
      const write = lostWrites().find(w => w.id === name);
      if (!write) throw usageError(`No change with an unknown result has the id ${name}.`, 'See them with gbrain services writes.');
      const n = write.note;
      await confirmed(n ? `Did you open ${n.service} as ${n.account} and look for what ${n.client} changed with ${n.tool} around ${n.at}? After this, agents may use ${n.tool} again.`
        : 'This note can\'t be read. Did you look in your services for a change with an unknown result? After this, agents may use the tool again.', v);
      clearWrite(write);
      return { doc: { cleared: { id: write.id, ...n } }, lines: [`Agents may use ${n ? `${n.tool} of ${n.service}` : 'the tool'} again. If the change is missing, ask the agent to make it again.`] };
    }
    case 'allow-unencrypted': {
      if (v.off) {
        await editRules(r => { delete r.unencrypted_logins_allowed_at; });
        const left = await savedLogins(vault);
        return {
          doc: { allowed: false, saved_logins: left },
          lines: ['GBrain saves no new login or key for a service on this computer.',
            ...(left.length ? [`Still saved without encryption, and agents can still use them: ${left.join(', ')}`, 'Delete one with gbrain services logout <service> --account <name>.'] : [])],
        };
      }
      const before = readRules().unencrypted_logins_allowed_at;
      if (!before) {
        if (!await acceptedByOwner()) return { doc: { allowed: false }, lines: ['Nothing was changed.'] };
        await editRules(r => { r.unencrypted_logins_allowed_at = new Date().toISOString(); });
      }
      return { doc: { allowed: true }, lines: [`Logins and keys for services are saved on this computer without encryption${before ? ` (allowed since ${before})` : ''}.`, 'Take it back with gbrain services allow-unencrypted --off'] };
    }
    default: {
      const doc = await listing();
      return {
        doc,
        lines: [...(doc.unencrypted_logins_allowed_at ? [`Logins and keys are saved without encryption (allowed since ${doc.unencrypted_logins_allowed_at}).`] : []), ...(doc.services.length === 0 ? ['No services yet. Add one with gbrain services add <service> --url <https address>.'] : [
          ...doc.services.map(s => `${s.name}  ${s.url}  ${s.accounts.map(a => `${a.account} (${a.kind === 'oauth2' ? 'login' : 'key'})`).join(', ') || 'no login yet'}`),
          ...doc.grants.map(g => `  ${g.client} (${g.user}, brain ${g.brain}) ${[...(g.tools.length ? [`reads ${g.tools.join(', ')}`] : []), ...(g.writes?.length ? [`changes data with ${g.writes.join(', ')}`] : [])].join(', ')} in ${g.service} as ${g.account}`),
        ])],
      };
    }
  }
}

export async function runServices(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const json = args.includes('--json');
  try {
    if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h')) { process.stdout.write(HELP); return; }
    const spec = Object.hasOwn(ALLOWED, sub) ? ALLOWED[sub]! : undefined;
    if (!spec) throw usageError(`There is no gbrain services ${sub}.`, `Use one of: ${Object.keys(ALLOWED).join(', ')}.`, { code: 'unknown_command' });
    const usage = `Use: gbrain services ${sub} ${spec.usage}`.trim();
    let parsed: ReturnType<typeof parse>;
    try { parsed = parse(rest); } catch { throw usageError(`gbrain services ${sub} got an option it doesn't know, or one without its value.`, usage); }
    const { values, positionals } = parsed;
    const given = (Object.keys(values) as Array<keyof Values>).filter(k => k !== 'json' || sub === 'serve');
    const missing = spec.needs.filter(k => !values[k]);
    const extra = given.filter(k => !spec.needs.includes(k) && !spec.may.includes(k));
    const named = /^<(\w+)>/.exec(spec.usage)?.[1];
    if (positionals.length !== (named ? 1 : 0) || missing.length || extra.length) {
      const needs = [...(named ? [`one ${named === 'id' ? 'id' : 'service name'}`] : []), ...spec.needs.map(k => `--${k}`)].join(', ') || 'nothing else';
      throw usageError(`gbrain services ${sub} needs ${needs}${extra.length ? `, and doesn't take ${extra.map(k => `--${k}`).join(', ')}` : ''}.`, usage);
    }
    if (sub === 'serve') return await serveServices(principal(values));
    let result: Awaited<ReturnType<typeof run>>;
    try { result = await run(sub, positionals[0] ?? '', values); } catch (e) {
      throw e instanceof InputError ? usageError(`${e.message}.`, usage) : e;
    }
    if (json) await writeJsonDocument(JSON.stringify({ ok: true, ...result.doc }, null, 2));
    else process.stdout.write(`${result.lines.join('\n')}\n`);
  } catch (e) {
    setCliExitVerdict(writeCliError(e, 'services', { json }));
  }
}
