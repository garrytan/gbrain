/**
 * Takes the readable sign-ins of Slack, ChatGPT, Claude, Fireflies and iMessage into the encrypted vault, tries each one
 * once from there so that its readable file can go, and says which readable copies are left and why.
 */
import { basename, dirname } from 'node:path';
import { VERSION } from '../../version.ts';
import { CredentialError } from '../creds/errors.ts';
import { assertSecretFileUncommitted, savedKeysInGitHistory } from '../creds/git-guard.ts';
import { savedKeysEncrypted } from '../creds/vault-custody.ts';
import { credentialsPath } from '../creds/vault.ts';
import { meetingProvider } from '../meetings/providers/index.ts';
import { slackApi } from '../slack/client.ts';
import { xProject } from '../x/client.ts';
import { ConnectorClient } from './client.ts';
import { connectorSignInWorked, readableCopies, readableSignIns, returnSignInsToFiles, savedSignIn, SIGN_IN_PROVIDERS, takeOverSignIn, type ReadableSignIn } from './credentials.ts';
import { getConnectorProvider } from './registry.ts';
import { isTokenProviderName, type ConnectorCredential, type CredentialProviderName } from './types.ts';

const TRY_MS = 15_000;
const NAMES: Record<CredentialProviderName, string> = { chatgpt: 'ChatGPT', claude: 'Claude', fireflies: 'Fireflies', slack: 'Slack', x: 'X', imessage: 'iMessage' };

/** What the owner should know about a readable copy, in one or two sentences. */
export function readableNote({ provider, files, why }: ReadableSignIn): string {
  const name = NAMES[provider], where = files.join(', ');
  switch (why) {
    case 'waiting': return `A readable copy of the ${name} sign-in is still on this computer. GBrain removes it as soon as the encrypted one has worked once, so the next time GBrain uses it. If it no longer works, sign in again, or remove it with gbrain creds remove ${provider}:default.`;
    case 'not_taken_over': return `The ${name} sign-in is not encrypted yet. Run gbrain creds encrypt. It encrypts it, or says what is missing.`;
    case 'other_key': return `The ${name} sign-in in ${where} is not encrypted, because another key is saved as ${provider}:default. To keep the one in use, run gbrain creds remove ${provider}:default. To use the other one, delete that file.`;
    case 'service_login': return `The ${name} sign-in in ${where} is not encrypted, because ${provider}:default holds the login of your connected service ${provider}. Log in to that service under another account name (gbrain services login ${provider} --account <name>). Then run gbrain services logout ${provider} --account default, and gbrain creds encrypt.`;
    case 'older': return `An older readable copy of the ${name} sign-in is in ${where}. GBrain uses the newer, encrypted one. Delete that file if you don't need it.`;
    case 'not_a_sign_in': return `GBrain can't read ${where} as a ${name} sign-in, so it was not encrypted. If you don't need that file, delete it and sign in again.`;
    case 'linked': return `The ${name} sign-in in ${files[0]} is readable. GBrain doesn't encrypt or remove it, because ${provider}.json is only a link to it and another program may keep it. To have it encrypted, put the file itself in the place of the link and run gbrain creds encrypt. Then delete the other one.`;
    case 'extra_copy': return `${where} can hold a readable copy of the ${name} sign-in. GBrain doesn't use it. Delete it if you don't need it.`;
  }
}

export interface SignInNotice { code: 'custody_sign_in_readable'; message: string }

/** The readable copies left beside an encrypted vault. */
export async function readableSignInNotices(vaultPath: string = credentialsPath()): Promise<SignInNotice[]> {
  const home = homeOf(vaultPath);
  if (home === null || !SIGN_IN_PROVIDERS.some(provider => readableCopies(provider, home).length > 0) || !await savedKeysEncrypted(vaultPath)) return [];
  const inGit = gitRefuses(vaultPath);
  return readableSignIns(home).map(left => ({ code: 'custody_sign_in_readable', message: inGit && left.why === 'not_taken_over' ? `The ${NAMES[left.provider]} sign-in is not encrypted yet. ${inGit}` : readableNote(left) }));
}

/** What to do about keys that were committed before they were encrypted, or null. GBrain changes no history. */
export async function committedKeysNote(vaultPath: string = credentialsPath()): Promise<string | null> {
  const home = homeOf(vaultPath);
  return home !== null && savedKeysInGitHistory(dirname(vaultPath)) && await savedKeysEncrypted(vaultPath)
    ? 'Git has commits with files that hold your saved keys. A key that was committed before you turned encryption on can still be read there. Replace it at its service.' : null;
}

/** Why nothing is saved into the vault while Git would commit it, or null. */
function gitRefuses(vaultPath: string): string | null {
  try { assertSecretFileUncommitted(vaultPath); return null; } catch (error) { return error instanceof CredentialError ? error.message : null; } // silent-read-ok: the save itself says any other problem
}

/** The sign-ins are beside the vault of a gbrain folder. A vault somewhere else has none. */
function homeOf(vaultPath: string): string | null {
  return basename(dirname(vaultPath)) === '.gbrain' ? dirname(dirname(vaultPath)) : null;
}

/** Gives an older gbrain its files back after the vault was decrypted. `kept`: sign-ins with a name of their own, which it doesn't know. */
export async function returnSignIns(vaultPath: string = credentialsPath()): Promise<{ returned: string[]; kept: string[] }> {
  const home = homeOf(vaultPath);
  const done = home === null ? { returned: [], kept: [] } : await returnSignInsToFiles(home);
  return { returned: done.returned.map(provider => NAMES[provider]), kept: done.kept };
}

/** Encrypts every readable sign-in beside `vaultPath`, and tries each one from there. Answers what is still readable. Never throws. `backUp` is for a caller that backs up the key itself. */
export async function tendSignIns(vaultPath: string = credentialsPath(), backUp?: (path: string) => Promise<unknown>): Promise<SignInNotice[]> {
  const home = homeOf(vaultPath);
  if (home === null) return [];
  await Promise.all(SIGN_IN_PROVIDERS.filter(provider => readableCopies(provider, home).length > 0).map(async provider => {
    try {
      await takeOverSignIn(provider, home, backUp);
      if (!readableSignIns(home).some(left => left.provider === provider && left.why === 'waiting')) return;
      const saved = savedSignIn(provider, undefined, home);
      if (saved?.source === 'vault' && await accepted(saved.cred)) await connectorSignInWorked(provider, undefined, home);
    } catch { /* silent-read-ok: the service said no or didn't answer, so its readable copy stays and the answer names it */ }
  }));
  return readableSignInNotices(vaultPath);
}

/** Whether the service accepts a sign-in now. iMessage answers only on the Mac its source names, so its next sync tries it. */
async function accepted(cred: ConnectorCredential): Promise<boolean> {
  const { provider } = cred, signal = AbortSignal.timeout(TRY_MS), limits = { maxRequests: 3, deadlineAt: Date.now() + TRY_MS };
  if (isTokenProviderName(provider)) {
    const common = { token: cred.accessToken ?? '', userAgent: `gbrain/${VERSION} (+https://github.com/garrytan/gbrain)`, ...limits };
    await (provider === 'slack' ? slackApi({ ...common, minDelayMs: 0 }).authTest(signal) : provider === 'x' ? xProject(common, signal) : meetingProvider(provider, common).probe(signal));
    return true;
  }
  const chat = getConnectorProvider(provider);
  if (!chat) return false;
  const client = new ConnectorClient({ baseUrl: chat.baseUrl, headers: () => chat.authHeaders(cred), refresh: chat.refreshAccessToken ? (c, signal) => chat.refreshAccessToken!(cred, c, signal) : undefined, ...limits });
  return (await chat.probe(client, signal)).ok;
}
