/**
 * commands/connectors/auth-token.ts — the API-token lane for providers that back
 * a source kind (`gbrain connectors auth fireflies --token -`, `gbrain connectors auth slack --token -`).
 *
 * The key arrives on stdin only: a key in argv lands in shell history and the
 * process list, so `--token <value>` is refused before anything is read. The
 * key is probed against the provider before it is saved (0600, never in
 * `sources.config`, the database or a log); a failed probe saves nothing
 * unless `--force`.
 */

import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { shellQuote } from '../../core/agent-output.ts';
import { directiveBlock } from '../../core/agent-markers.ts';
import { isHumanStdout, isInteractive } from '../../core/interaction.ts';
import { readStdinPayload } from '../../core/stdin-read.ts';
import { ConnectorAccessDeniedError, ConnectorAuthError, ConnectorRateLimitedError, type ConnectorFetch } from '../../core/connectors/client.ts';
import { commitConnectorCredentialAsync, signInPath } from '../../core/connectors/credentials.ts';
import type { ConnectorCredential, TokenProviderName } from '../../core/connectors/types.ts';
import { meetingProvider } from '../../core/meetings/providers/index.ts';
import { slackApi } from '../../core/slack/client.ts';
import { isValidSourceId } from '../../core/source-id.ts';
import { xProject } from '../../core/x/client.ts';
import { assertNever } from '../../core/types.ts';
import { VERSION } from '../../version.ts';
import { CREDENTIAL_INACTIVITY_MS, CREDENTIAL_MAX_BYTES } from './auth.ts';

export interface ApiTokenAuthFlags { account?: string; token?: string; cookie?: string; tryOauth: boolean; force: boolean }
export interface ApiTokenAuthDeps { fetchImpl?: ConnectorFetch; interactive?: boolean }

const PASTE_WAIT_MS = 300_000;

const accountArgs = (account?: string): string[] => account && account !== 'default' ? ['--account', account] : [];

function stdinArgv(provider: TokenProviderName, account?: string): string[] {
  return ['gbrain', 'connectors', 'auth', provider, ...accountArgs(account), '--token', '-'];
}

/** Who a token belongs to: the id stored as the credential's account, and a label for messages. `isPerson`: a Slack user's own token, not an app's. */
interface ProbedAccount { id: string | null; label: string | null; isPerson?: boolean }

/** What each provider's token is called, where the user copies it, and the source command that uses it. */
const PROVIDER_TEXT: Record<TokenProviderName, { what: string; where: string; add: string }> = {
  fireflies: { what: 'API key', where: "in Fireflies' settings, under Developer settings", add: 'gbrain sources add meetings --kind meetings --provider fireflies' },
  slack: { what: 'Slack app token', where: "on the OAuth & Permissions page of the user's own internal Slack app: the User OAuth Token (xoxp-…) to read everything the user can, direct messages included, for the user alone, or the Bot User OAuth Token (xoxb-…) to read only the channels the app is added to", add: 'gbrain sources add slack --kind slack --channels <channel-id,…>' },
  x: { what: "app's Bearer Token", where: 'under Keys and tokens of the app at console.x.com', add: 'gbrain sources add x --kind x --account <your-handle>' },
};

async function probeAccount(provider: TokenProviderName, token: string, deps: ApiTokenAuthDeps): Promise<ProbedAccount> {
  const common = { token, userAgent: `gbrain/${VERSION} (+https://github.com/garrytan/gbrain)`, maxRequests: 3, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) };
  switch (provider) {
    case 'fireflies': {
      const account = await meetingProvider(provider, common).probe();
      return { id: account.userId, label: account.email ?? account.name };
    }
    case 'slack': {
      const account = await slackApi({ ...common, minDelayMs: 0 }).authTest();
      return { id: account.teamId, label: account.team ?? account.teamId, isPerson: !account.botId };
    }
    case 'x': return { ...await xProject(common), label: null };
    default: return assertNever(provider);
  }
}

async function probe(provider: TokenProviderName, token: string, deps: ApiTokenAuthDeps): Promise<{ ok: true; account: ProbedAccount } | { ok: false; detail: string }> {
  try {
    return { ok: true, account: await probeAccount(provider, token, deps) };
  } catch (error) {
    if (error instanceof ConnectorAuthError) return { ok: false, detail: `the ${PROVIDER_TEXT[provider].what} was rejected; copy a fresh one` };
    if (error instanceof ConnectorAccessDeniedError) return { ok: false, detail: 'the key may not read this account' };
    if (error instanceof ConnectorRateLimitedError) return { ok: false, detail: 'the provider rate-limited the check; try again later' };
    return { ok: false, detail: error instanceof Error ? error.message.slice(0, 200) : 'the check failed' };
  }
}

export async function runApiTokenAuth(provider: TokenProviderName, flags: ApiTokenAuthFlags, deps: ApiTokenAuthDeps = {}): Promise<void> {
  const example = `printf '%s' "$KEY" | ${shellQuote(stdinArgv(provider, flags.account))}`;
  if (flags.cookie !== undefined || flags.tryOauth) {
    console.error(`${provider} uses an API key, not a cookie or OAuth. Pipe the key on stdin: ${example}`);
    setCliExitVerdict(1);
    return;
  }
  if (provider === 'x' && accountArgs(flags.account).length) {
    console.error('One app key reads every X account, so it is saved without --account. Name the account when you add it: gbrain sources add x --kind x --account <handle>');
    setCliExitVerdict(1);
    return;
  }
  if (flags.token !== undefined && flags.token !== '-') {
    console.error(`A ${provider} API key on the command line lands in shell history and the process list, so it was not used or saved. Pipe it on stdin instead: ${example}`);
    setCliExitVerdict(1);
    return;
  }
  const interactive = deps.interactive ?? isInteractive();
  if (flags.token !== '-' && !interactive) {
    const human = deps.interactive === undefined && isHumanStdout();
    process.stdout.write(directiveBlock({
      ask: human
        ? `Copy your ${PROVIDER_TEXT[provider].what} (${PROVIDER_TEXT[provider].where}), then pass it on stdin.`
        : `Ask the user for their ${PROVIDER_TEXT[provider].what} (${PROVIDER_TEXT[provider].where}), then pass it on stdin.`,
      why: `Syncing ${provider} needs the user's own ${PROVIDER_TEXT[provider].what}, and only the user can copy it.`,
      risk: `The token reads what the user's ${provider} account can read; gbrain stores it only on this machine (0600) and sends it only to ${provider}.`,
      consent: 'credentials',
      actor: 'user',
      next: 'tell_user_to_run',
      if_yes: example,
      if_no: 'Nothing was saved.',
      verify: ['gbrain', 'connectors', 'status', provider, ...accountArgs(flags.account)].join(' '),
    }, { human }));
    setCliExitVerdict(1);
    return;
  }
  if (flags.token !== '-') console.error(`Paste your ${PROVIDER_TEXT[provider].what}, then Ctrl-D:`);
  const read = await readStdinPayload(example, { credential: true, maxBytes: CREDENTIAL_MAX_BYTES, inactivityMs: CREDENTIAL_INACTIVITY_MS,
    ...(flags.token !== '-' ? { firstByteMs: PASTE_WAIT_MS } : {}) });
  if (!read.ok) { console.error(read.message); setCliExitVerdict(1); return; }
  const token = read.text.trim();
  if (!token) { console.error(`No API key arrived on stdin. ${example}`); setCliExitVerdict(1); return; }
  if (!await verifyAndSaveApiToken(provider, token, { force: flags.force, account: flags.account, ...deps })) setCliExitVerdict(1);
}

/** Probes the key, then saves it 0600; a failed probe saves nothing unless `force`. Returns whether it was saved. */
export async function verifyAndSaveApiToken(provider: TokenProviderName, token: string, opts: ApiTokenAuthDeps & { force: boolean; account?: string }): Promise<boolean> {
  const verdict = await probe(provider, token, opts);
  if (verdict.ok) console.log(`✓ ${provider}: ${PROVIDER_TEXT[provider].what} verified for ${verdict.account.label ?? 'the account'}.`);
  else console.error(`✗ ${provider}: ${verdict.detail}.`);
  if (!verdict.ok && !opts.force) {
    console.error(`${PROVIDER_TEXT[provider].what} NOT saved (the check failed). Re-run with --force to save it anyway.`);
    return false;
  }
  const cred: ConnectorCredential = {
    provider, ...(opts.account ? { account: opts.account } : {}), strategy: 'api-token', accessToken: token, savedAt: new Date().toISOString(),
    ...(verdict.ok ? { ...(verdict.account.id ? { accountId: verdict.account.id } : {}), ...(verdict.account.label ? { accountLabel: verdict.account.label } : {}) } : {}),
  };
  await commitConnectorCredentialAsync(cred);
  console.log(`Saved the ${PROVIDER_TEXT[provider].what} to ${signInPath(provider, opts.account)} (0600).`);
  const ofAccount = `slack-${opts.account ?? ''}`, asPerson = isValidSourceId(ofAccount) ? ofAccount : 'slack';
  const isPerson = verdict.ok && verdict.account.isPerson === true;
  const source = isPerson ? asPerson : provider === 'fireflies' ? 'meetings' : provider;
  const add = isPerson ? `gbrain sources add ${asPerson} --kind slack --account ${opts.account ?? 'default'}` : [PROVIDER_TEXT[provider].add, ...accountArgs(opts.account)].join(' ');
  console.log(['', 'Next steps:',
    `  ${add}   # add the source (nothing syncs yet)`,
    `  gbrain sync --source ${source}   # the first sync; autopilot keeps it fresh after that`,
  ].join('\n'));
  return true;
}
