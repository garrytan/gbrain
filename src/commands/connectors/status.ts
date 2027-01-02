/**
 * commands/connectors/status.ts — `gbrain connectors status [provider] [--json]`.
 *
 * Reuses the `connectors_status` op handler shape via the same helpers, but runs
 * locally (trusted). Never prints the raw cookie/token — only provenance,
 * expiry, and sync state. `unresolved` lists conversations the source has not
 * archived yet (#6387): attempts, next retry, and whether only a `--full` sync
 * can retry them. `undecided` lists those whose owner has to say what to do
 * about an older page from another program.
 */

import type { BrainEngine } from '../../core/engine.ts';
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { connectorProviders, getConnectorProvider } from '../../core/connectors/registry.ts';
import { connectorAccountNames, credentialMode, SIGN_INS_LOCKED, signInStatus } from '../../core/connectors/credentials.ts';
import { isTokenProviderName } from '../../core/connectors/types.ts';
import {
  authErrorAtKey,
  autoSyncKey,
  connectorRef,
  connectorRefArgs,
  isTruthy,
  readConnectorState,
  sourceNotChosen,
  sourceOfSignIn,
} from '../../core/connectors/config-keys.ts';
import { takeAccountFlag } from './account-flag.ts';
import { fullSyncArgv, readFailedLedger, toolResultsNote, undecided } from '../../core/connectors/failed-ledger.ts';

const UNDECIDED_NAMED = 10;


export async function runConnectorStatus(engine: BrainEngine, argv: string[]): Promise<void> {
  const { rest: args, account } = takeAccountFlag(argv);
  const json = args.includes('--json');
  const only = args.find((a) => !a.startsWith('-'));
  if (only && isTokenProviderName(only)) {
    const rows = (account === undefined ? connectorAccountNames(only) : [account]).map(name => {
      const { resolved, problem } = signInStatus(only, name), key = resolved?.cred.accessToken ? resolved : null;
      return { provider: only, account: name, credential_present: !!key, credential_source: key?.source ?? null, credential_file_mode: credentialMode(only, name), ...(problem ? { credential_problem: problem } : {}) };
    });
    if (json) console.log(JSON.stringify({ providers: rows }, null, 2));
    else for (const row of rows) {
      const named = `${only}${row.account === 'default' ? '' : `:${row.account}`}`, args = `${only}${row.account === 'default' ? '' : ` --account ${row.account}`}`;
      console.log(row.credential_present ? `${named}  credential: ${row.credential_source}` : row.credential_problem ? `${named}  ${SIGN_INS_LOCKED}` : `${named}  no credential (gbrain connectors auth ${args} --token -)`);
    }
    if (rows.some(row => !row.credential_present)) setCliExitVerdict(1);
    return;
  }
  const providers = only
    ? [getConnectorProvider(only)].filter(Boolean)
    : [...connectorProviders];
  if (only && providers.length === 0) {
    console.error(`Unknown provider: ${only}`);
    setCliExitVerdict(1);
    return;
  }

  const rows = [];
  for (const { prov, name } of providers.flatMap(prov => prov ? (account === undefined ? connectorAccountNames(prov.name) : [account]).map(name => ({ prov, name })) : [])) {
    const ref = connectorRef(prov.name, name), sourceId = await sourceOfSignIn(engine, ref);
    const { resolved, problem } = signInStatus(prov.name, name);
    const ledger = sourceId ? await readFailedLedger(engine, ref, sourceId) : {};
    const undecidedIds = new Set(undecided(ledger));
    const unresolved = Object.entries(ledger).filter(([id]) => !undecidedIds.has(id)).map(([id, e]) => ({
      id,
      attempts: e.attempts,
      updated_at: e.updatedAt,
      next_retry_at: e.nextRetryAt ?? null,
      ...(e.code ? { code: e.code } : {}),
      needs_full_sync: !!prov.routesByOrg && !e.orgId,
    }));
    rows.push({
      provider: prov.name,
      account: name,
      strategies: prov.strategies,
      spec_target_status: prov.specTarget.status,
      credential_present: !!resolved,
      credential_source: resolved?.source ?? null,
      credential_file_mode: credentialMode(prov.name, name),
      ...(problem ? { credential_problem: problem } : {}),
      token_expires_at: resolved?.cred.expiresAt ?? null,
      auto_sync: isTruthy(await engine.getConfig(autoSyncKey(prov.name))),
      source_id: sourceId,
      last_sync_at: sourceId && await readConnectorState(engine, ref, sourceId, 'last_sync_at'),
      auth_error_at: (await engine.getConfig(authErrorAtKey(ref))) || null,
      watermark_iso: sourceId && await readConnectorState(engine, ref, sourceId, 'watermark_iso'),
      unresolved,
      undecided: [...undecidedIds].map((id) => ({ id, title: ledger[id]!.title ?? null, code: ledger[id]!.code, updated_at: ledger[id]!.updatedAt, page: ledger[id]!.page ?? null })),
      tool_results_note: toolResultsNote(Object.values(ledger)),
    });
  }

  if (json) {
    console.log(JSON.stringify({ providers: rows }, null, 2));
    return;
  }

  for (const r of rows) {
    const ref = connectorRef(r.provider, r.account);
    const cred = r.credential_present ? `credential: ${r.credential_source}` : r.credential_problem ? SIGN_INS_LOCKED : 'no credential';
    const auth = r.auth_error_at ? `  ⚠ auth error at ${r.auth_error_at} (re-auth: gbrain connectors auth ${connectorRefArgs(ref).join(' ')})` : '';
    console.log(
      `${ref}  [${r.spec_target_status}]  ${cred}  auto_sync=${r.auto_sync}\n` +
        `  last_sync: ${r.last_sync_at ?? 'never'}  watermark: ${r.watermark_iso ?? 'none'}${auth}` +
        (!ref.includes(':') || !r.credential_present ? '' : `\n  source: ${r.source_id ?? sourceNotChosen(ref)}`),
    );
    for (const u of r.undecided.slice(0, UNDECIDED_NAMED)) {
      console.log(`  maybe the same: ${u.id}${u.title ? ` "${u.title}"` : ''}${u.page ? ` and ${u.page.slug} (source ${u.page.source_id})` : ''}`);
    }
    if (r.undecided.length) {
      console.log(`  ${r.undecided.length} conversation(s) not saved until you decide${r.undecided.length > UNDECIDED_NAMED ? ' (--json lists them all)' : ''}: gbrain connectors sync ${connectorRefArgs(ref).join(' ')} --source ${r.source_id} ` +
        '--same <ID,ID> saves nothing of them, also not what the older page lacks; --as-new <ID,ID> saves them on pages of their own as well');
    }
    if (r.unresolved.length === 0 || r.source_id === null) continue;
    const needsFull = r.unresolved.filter((u) => u.needs_full_sync).length;
    console.log(
      `  ⚠ archive incomplete: ${r.unresolved.length} conversation(s) not archived yet; sync retries them automatically` +
        (r.tool_results_note ? `; ${r.tool_results_note}` : '') +
        (needsFull ? `; ${needsFull} need one full re-sync (re-downloads the whole history; ask first): ${fullSyncArgv(ref, r.source_id).join(' ')}` : ''),
    );
  }
}
