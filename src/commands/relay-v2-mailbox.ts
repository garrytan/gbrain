/**
 * Standalone CLI command group: `gbrain relay mailbox <route|purge|keygen>`.
 *
 * Strictly pre-connect and engine-free: operates ONLY on the isolated
 * mode-0600 RelayV2Store (`<GBRAIN_HOME>/relay/relay-v2.sqlite`). Never imports
 * src/relay/ or BrainEngine.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { generateRelayV2X25519Keypair } from '../relay-session/mailbox-e2ee.ts';
import {
  createMailboxRoute,
  listMailboxRoutes,
  purgeMailboxMessages,
  revokeMailboxRoute,
} from '../relay-session/mailbox-store.ts';
import { resolveDefaultRelayV2DbPath } from '../relay-session/paths.ts';
import { openRelayV2Store } from '../relay-session/store.ts';

function hasFlag(args: readonly string[], flag: string): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === flag) return true;
  }
  return false;
}

function readFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') break;
    if (cur === flag) {
      const next = args[i + 1];
      if (next === undefined || next.trim().length === 0 || next.startsWith('--')) {
        throw new Error(`Missing or empty value for ${flag}`);
      }
      return next;
    }
  }
  return undefined;
}

function readFirstPositional(args: readonly string[], valueFlags: ReadonlySet<string>): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') return args[i + 1];
    if (cur.startsWith('-')) {
      if (!cur.includes('=') && valueFlags.has(cur)) i++;
      continue;
    }
    return cur;
  }
  return undefined;
}

function parseOptionalInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || String(n) !== raw.trim()) {
    throw new Error(`${name} must be an integer`);
  }
  return n;
}

function writePrivateKeyFileAtomic(filePath: string, content: string): string {
  const abs = resolve(filePath);
  const dir = dirname(abs);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory parent for key file: ${dir}`);
  }
  const tmp = `${abs}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
  try {
    writeFileSync(fd, content.endsWith('\n') ? content : content + '\n', 'utf8');
  } finally {
    closeSync(fd);
  }
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  try {
    renameSync(tmp, abs);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* silent-read-ok */ }
    throw err;
  }
  return abs;
}

async function emitOutput(jsonMode: boolean, doc: unknown, human: string): Promise<void> {
  await writeStdoutFinal(jsonMode ? JSON.stringify(doc, null, 2) + '\n' : (human.endsWith('\n') ? human : human + '\n'));
}

async function printMailboxHelp(): Promise<void> {
  await writeStdoutFinal(
    [
      'Usage: gbrain relay mailbox <subcommand> [options]',
      '',
      'Manage Agent Relay v2 peer mailbox routes, X25519 keys, and retention purges in relay-v2.sqlite.',
      '',
      'Subcommands:',
      '  keygen                       Generate an X25519 keypair for e2ee_v1 mailbox payloads',
      '                               [--out-key-file <path>] [--json]',
      '  route create                 Allow directed (or bidirectional) messaging between peer principals',
      '                               --from <principal> --to <principal> [--bidirectional] [--require-e2ee]',
      '                               [--allowed-thread-prefix <prefix>] [--retention-seconds <n>] [--db-path <path>] [--json]',
      '  route list                   List configured mailbox routes',
      '                               [--from <id>] [--to <id>] [--include-revoked] [--db-path <path>] [--json]',
      '  route revoke                 Revoke a mailbox route immediately (and drop pending webhooks)',
      '                               <route_id> | --route-id <id> | (--from <p> --to <p> [--bidirectional])',
      '                               [--db-path <path>] [--json]',
      '  purge                        Scrub or delete expired/selected mailbox messages from relay-v2.sqlite',
      '                               (--expired | --thread-id <id> | --message-id <id> | --before <iso>)',
      '                               [--hard-delete] [--yes] [--db-path <path>] [--json]',
    ].join('\n') + '\n',
  );
}

async function runMailboxRoute(args: string[]): Promise<void> {
  const action = args[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    await printMailboxHelp();
    return;
  }
  const rest = args.slice(1);
  if (hasFlag(rest, '--help') || hasFlag(rest, '-h')) {
    await printMailboxHelp();
    return;
  }

  const jsonMode = hasFlag(rest, '--json');
  const dbPath = readFlagValue(rest, '--v2-db-path') ?? readFlagValue(rest, '--db-path') ?? resolveDefaultRelayV2DbPath();
  const store = openRelayV2Store({ dbPath });

  try {
    if (action === 'create' || action === 'allow') {
      const fromPrincipal = readFlagValue(rest, '--from');
      const toPrincipal = readFlagValue(rest, '--to');
      if (!fromPrincipal || !toPrincipal) {
        throw new Error('gbrain relay mailbox route create requires --from <principal> and --to <principal>');
      }
      const bidirectional = hasFlag(rest, '--bidirectional');
      const requireE2ee = hasFlag(rest, '--require-e2ee');
      const allowedThreadPrefix = readFlagValue(rest, '--allowed-thread-prefix');
      const retentionSeconds = parseOptionalInt(readFlagValue(rest, '--retention-seconds'), '--retention-seconds');
      const routes = createMailboxRoute(store, {
        from_principal_id: fromPrincipal,
        to_principal_id: toPrincipal,
        bidirectional,
        require_e2ee: requireE2ee,
        allowed_thread_prefix: allowedThreadPrefix ?? null,
        retention_seconds: retentionSeconds ?? null,
      });
      const human = routes
        .map(
          (r) =>
            `Allowed route ${r.route_id}: ${r.from_principal_id} -> ${r.to_principal_id} (require_e2ee=${r.require_e2ee}${r.allowed_thread_prefix ? ' prefix=' + r.allowed_thread_prefix : ''}${r.retention_seconds !== null ? ' retention=' + r.retention_seconds + 's' : ''})`,
        )
        .join('\n');
      await emitOutput(jsonMode, { ok: true, routes }, human);
      return;
    }

    if (action === 'list') {
      const fromPrincipal = readFlagValue(rest, '--from');
      const toPrincipal = readFlagValue(rest, '--to');
      const includeRevoked = hasFlag(rest, '--include-revoked');
      const routes = listMailboxRoutes(store, {
        from_principal_id: fromPrincipal,
        to_principal_id: toPrincipal,
        include_revoked: includeRevoked,
      });
      const human =
        routes.length === 0
          ? 'No Relay v2 mailbox routes configured.'
          : routes
              .map((r) => {
                const state = r.revoked_at ? `revoked:${r.revoked_at}` : 'active';
                return `${r.route_id}  [${state}]  ${r.from_principal_id} -> ${r.to_principal_id}  e2ee=${r.require_e2ee ? 'required' : 'optional'}`;
              })
              .join('\n');
      await emitOutput(jsonMode, { ok: true, routes }, human);
      return;
    }

    if (action === 'revoke') {
      const valueFlags = new Set(['--route-id', '--from', '--to', '--db-path', '--v2-db-path']);
      const routeId = readFlagValue(rest, '--route-id') ?? readFirstPositional(rest, valueFlags);
      const fromPrincipal = readFlagValue(rest, '--from');
      const toPrincipal = readFlagValue(rest, '--to');
      const bidirectional = hasFlag(rest, '--bidirectional');

      if (!routeId && (!fromPrincipal || !toPrincipal)) {
        throw new Error('gbrain relay mailbox route revoke requires <route_id> | --route-id <id> | (--from <p> --to <p>)');
      }
      const res = revokeMailboxRoute(store, {
        ...(routeId ? { route_id: routeId } : { from_principal_id: fromPrincipal, to_principal_id: toPrincipal, bidirectional }),
      });
      const ok = res.revoked_routes > 0;
      await emitOutput(
        jsonMode,
        { ok, ...res },
        ok
          ? `Revoked ${res.revoked_routes} mailbox route(s) (cancelled ${res.cancelled_webhooks} pending webhook(s)).`
          : 'No matching active mailbox route found.',
      );
      if (!ok) setCliExitVerdict(1);
      return;
    }

    throw new Error(`Unknown relay mailbox route subcommand '${action}'. Run 'gbrain relay mailbox --help'.`);
  } finally {
    store.close();
  }
}

export async function runRelayV2Mailbox(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    await printMailboxHelp();
    return;
  }
  const rest = args.slice(1);

  if (sub === 'route') {
    await runMailboxRoute(rest);
    return;
  }

  if (hasFlag(rest, '--help') || hasFlag(rest, '-h')) {
    await printMailboxHelp();
    return;
  }

  const jsonMode = hasFlag(rest, '--json');

  if (sub === 'keygen') {
    const outKeyFile = readFlagValue(rest, '--out-key-file');
    const kp = generateRelayV2X25519Keypair();
    if (outKeyFile) {
      const savedPath = writePrivateKeyFileAtomic(outKeyFile, kp.privateKeyPem);
      await emitOutput(
        jsonMode,
        { ok: true, x25519_pubkey_b64url: kp.publicKeyB64Url, key_file: savedPath },
        `Generated X25519 keypair:\n  x25519_pubkey_b64url: ${kp.publicKeyB64Url}\n  key_file:             ${savedPath} (mode 0600)`,
      );
      return;
    }
    await emitOutput(
      jsonMode,
      { ok: true, x25519_pubkey_b64url: kp.publicKeyB64Url, x25519_private_key_pem: kp.privateKeyPem },
      `Generated X25519 keypair:\n  x25519_pubkey_b64url: ${kp.publicKeyB64Url}\n  x25519_private_key_pem: (shown once — save securely)\n${kp.privateKeyPem.trimEnd()}`,
    );
    return;
  }

  if (sub === 'purge') {
    const dbPath = readFlagValue(rest, '--v2-db-path') ?? readFlagValue(rest, '--db-path') ?? resolveDefaultRelayV2DbPath();
    const expiredFlag = hasFlag(rest, '--expired');
    const threadId = readFlagValue(rest, '--thread-id');
    const messageId = readFlagValue(rest, '--message-id');
    const before = readFlagValue(rest, '--before');
    const hardDelete = hasFlag(rest, '--hard-delete');
    const confirmed = hasFlag(rest, '--yes');

    const explicitCount = [expiredFlag, Boolean(threadId), Boolean(messageId), Boolean(before)].filter(Boolean).length;
    if (explicitCount > 1) {
      throw new Error('Specify only one selector: --expired, --thread-id <id>, --message-id <id>, or --before <iso>');
    }
    const useExpired = expiredFlag || explicitCount === 0;
    if ((!useExpired || hardDelete) && !confirmed) {
      throw new Error('Refusing active or hard-delete mailbox purge without explicit confirmation flag (--yes).');
    }
    const store = openRelayV2Store({ dbPath });
    try {
      const res = purgeMailboxMessages(store, {
        expired: useExpired ? true : undefined,
        thread_id: threadId,
        message_id: messageId,
        before,
        hard_delete: hardDelete,
      });
      await emitOutput(
        jsonMode,
        { ok: true, ...res },
        `Purged ${res.purged_messages} message(s), hard-deleted ${res.hard_deleted}, cancelled ${res.cancelled_webhooks} pending webhook(s).`,
      );
    } finally {
      store.close();
    }
    return;
  }

  throw new Error(`Unknown relay mailbox subcommand '${sub}'. Run 'gbrain relay mailbox --help'.`);
}
