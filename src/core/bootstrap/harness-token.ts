/**
 * The token step of `gbrain bootstrap harness`: which earlier token each app's new token takes over from, the mint
 * itself, and what an install says when the record or the brain no longer tells what that token may read.
 */
import { loadConfig, toEngineConfig } from '../config.ts';
import { createEngine } from '../engine-factory.ts';
import type { BrainEngine } from '../engine.ts';
import { grantFromTokenRow } from '../grants/model.ts';
import { assertTokenLimitsReadable, describeTokenLimits, mintLegacyToken, mintReplacementToken, readStoredToken, TokenLimitsUnreadable, uncarriedPrivatePagesNote, type MintedLegacyToken } from '../token-mint.ts';
import { NAME_THE_SOURCE, NOT_CHANGED, OTHER_LIMITS, REVOKE_EARLIER_TOKEN, type HarnessReceipt, type HarnessTarget } from './format.ts';
import type { HarnessDeps } from './harness.ts';
import { LABEL, recordFor } from './harness-apps.ts';
import { BootstrapError } from './lock.ts';

type Host = HarnessTarget['host'];

/** The earlier token an app's new token takes over from: the bearer the app's settings hold, else its id on the record. */
export interface TokenCarry { fromId?: string; fromBearer?: string; explicitSource: boolean; policyAdded: string[] }

export interface MintedHarnessToken extends MintedLegacyToken {
  /** With a `carry`: the token whose limits were taken over, or null when the brain no longer has it. */
  carriedFrom?: string | null;
  /** One line for the user: what the new token may do. */
  limits?: string;
}

async function withBrain<T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const cfg = loadConfig();
  if (!cfg) {
    throw new Error('no brain configured — run `gbrain init` first (the harness wires an EXISTING brain).');
  }
  const engineConfig = toEngineConfig(cfg);
  const engine = await createEngine(engineConfig);
  await engine.connect(engineConfig);
  try {
    return await run(engine);
  } finally {
    await engine.disconnect();
  }
}

/** The stored row a carry names. Throws when nothing says what the new token may do; undefined only when --source was named. */
async function carriedRow(engine: BrainEngine, carry: TokenCarry, outcome = NOT_CHANGED): Promise<Record<string, unknown> | undefined> {
  const row = (carry.fromBearer ? await readStoredToken(engine, { bearer: carry.fromBearer }) : undefined)
    ?? (carry.fromId ? await readStoredToken(engine, { id: carry.fromId }) : undefined);
  if (!row) {
    if (!carry.explicitSource) throw sourcesUnknown('The brain no longer has the token this install uses', outcome);
    return undefined;
  }
  await assertTokenLimitsReadable(engine, row).catch((e) => {
    throw e instanceof TokenLimitsUnreadable ? limitsUnreadable(e, outcome) : e;
  });
  return row;
}

/** Production mint: open the configured engine just long enough to insert. */
export async function mintHarnessToken(opts: Parameters<NonNullable<HarnessDeps['mint']>>[0]): Promise<MintedHarnessToken> {
  return withBrain(async (engine) => {
    const prior = opts.carry ? await carriedRow(engine, opts.carry, 'No new token was made for this app.') : undefined;
    let sourceGrant = opts.sourceGrant;
    if (!sourceGrant) {
      // [C2] Mirror the stdio lane's federation: no explicit --source →
      // reads span the federated=true sources, write floor 'default'.
      try {
        const { localFederatedSourceIds } = await import('../source-resolver.ts');
        sourceGrant = await localFederatedSourceIds(engine, 'default', 'seed_default');
      } catch {
        sourceGrant = undefined; // historical default floor
      }
    }
    const fresh = { name: opts.name, scopes: opts.scopes, ...(sourceGrant && sourceGrant.length > 0 ? { sourceGrant } : {}) };
    const minted = prior && opts.carry
      ? await mintReplacementToken(engine, prior, { ...fresh, ...opts.carry, allowedOperations: opts.allowedOperations ?? await harnessOperationSnapshot(false) })
        .catch((e) => { throw e instanceof TokenLimitsUnreadable ? limitsUnreadable(e, 'No new token was made for this app.') : e; })
      : await mintLegacyToken(engine, { ...fresh, takesHolders: ['world'], ...(opts.allowedOperations !== undefined ? { allowedOperations: opts.allowedOperations } : {}) });
    return { ...minted, limits: describeTokenLimits((await readStoredToken(engine, { id: minted.id }))!),
      ...(opts.carry ? { carriedFrom: prior ? String(prior.id) : null } : {}) };
  });
}

/** Read-only, before anything is written: every earlier token still says what its replacement may do. */
export async function checkCarriedTokens(carries: TokenCarry[]): Promise<void> {
  await withBrain(async (engine) => {
    for (const carry of carries) {
      const row = await carriedRow(engine, carry);
      const drift = row ? grantFromTokenRow(row).drift : [];
      if (drift.length) throw limitsUnreadable(new TokenLimitsUnreadable(row!, `has two different stored values for its ${drift.join(' and ')}`,
        `Choose one with gbrain auth rescope --id ${row!.id} --adopt-columns (or --adopt-permissions).`), NOT_CHANGED);
    }
  });
}

/**
 * What the record says about the apps' tokens before a new one exists. A first install says so, and the first token takes
 * that back. Otherwise an app whose earlier token the record cannot name gets an entry without an id, so a repeat of a
 * stopped run asks for the source again instead of taking it for a first install. The skills policy of a token that is
 * about to be replaced stays, so a repeat still knows what a change of policy adds.
 */
export function tokensBeforeMint(prior: HarnessReceipt | null, run: { firstInstall: boolean; hosts: Host[]; name: string; skillsPolicy: HarnessReceipt['skills_policy'] }, carries: Map<Host, TokenCarry>): Pick<HarnessReceipt, 'harness_tokens' | 'first_install' | 'skills_policy'> {
  if (run.firstInstall || prior?.first_install) return { harness_tokens: {}, first_install: true, skills_policy: run.skillsPolicy };
  const unnamed = run.hosts.filter(host => !carries.get(host)?.fromId);
  return {
    harness_tokens: { ...prior?.harness_tokens, ...Object.fromEntries(unnamed.map(host => [host, { minted: false, name: run.name }])) },
    skills_policy: [...carries.values()].some(carry => carry.fromId) ? prior?.skills_policy : run.skillsPolicy,
  };
}

function sourcesUnknown(what: string, outcome = NOT_CHANGED): BootstrapError {
  return new BootstrapError('RECEIPT_INCOMPLETE', `${what}, so gbrain does not know which sources the new token should read. ${outcome} ` +
    `${NAME_THE_SOURCE} ${REVOKE_EARLIER_TOKEN} ${OTHER_LIMITS}`);
}

function limitsUnreadable(e: TokenLimitsUnreadable, outcome: string): BootstrapError {
  return new BootstrapError('RECEIPT_INCOMPLETE', `gbrain cannot tell what the new token may do. ${outcome} ${e.message}`);
}

/**
 * Before anything is written: the earlier token each app's new token takes over from. Without --source the run stops
 * when nothing says what an app's token may read. An app gets no entry on a first install.
 */
export async function planTokenCarries(run: {
  record: HarnessReceipt | null; firstInstall: boolean; hosts: Host[]; explicitSource: boolean; explicitPolicy: boolean; allowedOperations: string[];
  bearerOf: (host: Host) => Promise<string | null>;
}, d: Pick<Required<HarnessDeps>, 'checkCarriedTokens' | 'pgliteLiveServe'>): Promise<Map<Host, TokenCarry>> {
  const carries = new Map<Host, TokenCarry>();
  if (run.firstInstall || run.record?.first_install) return carries;
  for (const host of run.hosts) {
    // #5893: what a skills-policy change adds to this app's token. Only --skills changes it: without one, another app's choice doesn't.
    const before = run.explicitPolicy ? await harnessOperationSnapshot(!!run.record && recordFor(run.record, host).skills_policy === 'follow') : run.allowedOperations;
    const policyAdded = run.allowedOperations.filter(op => !before.includes(op));
    // An app without its own entry may hold a token of its own; the shared one stands in only when it holds none.
    const own = run.record?.harness_tokens?.[host];
    const entry = own ?? run.record?.token;
    const fromId = entry?.minted ? entry.id : undefined;
    if (!fromId && !run.explicitSource) throw sourcesUnknown('The install record does not name a token gbrain made for every app this run connects');
    const fromBearer = own && fromId ? null : await run.bearerOf(host).catch(() => null);
    if (fromId || fromBearer) carries.set(host, { ...(fromId ? { fromId } : {}), ...(fromBearer ? { fromBearer } : {}), explicitSource: run.explicitSource, policyAdded: fromId ? policyAdded : [] });
  }
  // A live serve holds a PGLite brain: the mint step refuses there and prints the steps.
  if (carries.size && !d.pgliteLiveServe()) await d.checkCarriedTokens([...carries.values()]);
  return carries;
}

/** What a run prints about a new token right after its mint: what it did not take over, and which command sets it again. */
export function mintedTokenNotes(minted: MintedHarnessToken, run: { recovering: boolean; revokes: string[] }): { info: string[]; warn: string[] } {
  const limits = recoveredLimitsNote(minted, run);
  return {
    info: [
      ...(minted.withheldOperations?.length ? [`token ${minted.name}: carried the previous grants; ${minted.withheldOperations.length} newer operation(s) withheld — preview with \`gbrain auth rescope --id ${minted.id} --refresh-operations\`.`] : []),
      ...(minted.uncarriedPrivatePages ? [uncarriedPrivatePagesNote(minted.name, minted.uncarriedPrivatePages)] : []),
      ...(minted.uncarriedRights?.length ? [`token ${minted.name}: not carried over from the earlier token: ${minted.uncarriedRights.join('; ')}. Grant them again with \`gbrain auth rescope --id ${minted.id}\` and the option shown.`] : []),
    ],
    warn: limits ? [limits] : [],
  };
}

/** What a new token may do. When the record had no entry for the app, also the command that narrows it. */
export function tokenLimitsLine(minted: MintedHarnessToken, app: Host, record: HarnessReceipt | null): string {
  const line = `token ${minted.name}: ${minted.limits}`;
  // A record from before one token per app names one token for all of them.
  const known = record?.harness_tokens ? record.harness_tokens[app] : record?.targets.some(t => t.host === app && t.kind === 'mcp');
  if (!record || record.first_install || known) return line;
  return `${line}. The install record had no entry for ${LABEL[app]}. If it should do less: gbrain auth rescope --id ${minted.id} --sources <id1,id2,...> --scopes <read,write,...> --operations <op1,op2,...>, and gbrain auth set-min-trust ${minted.id} <tier> for its trust floor`;
}

/** What a run that named its source because the record could not say prints about the earlier token's other limits. */
function recoveredLimitsNote(minted: MintedHarnessToken, run: { recovering: boolean; revokes: string[] }): string | null {
  if (minted.carriedFrom === null || (run.recovering && minted.carriedFrom === undefined)) {
    return `token ${minted.name}: other limits set on an earlier token, such as allowed operations, are not carried over; ` +
      `set them again with \`gbrain auth rescope --id ${minted.id} --operations <op1,op2,...>\`. ${REVOKE_EARLIER_TOKEN}`;
  }
  if (!run.recovering) return null;
  return `token ${minted.name}: kept the other limits of the earlier token ${minted.carriedFrom}, such as its allowed operations.` +
    (run.revokes.includes(minted.carriedFrom!) ? '' : ` If that token is still active, revoke it with gbrain auth revoke --id ${minted.carriedFrom}`);
}

export async function harnessOperationSnapshot(follow: boolean): Promise<string[]> {
  const [{ operations }, { addedOnlyByName }] = await Promise.all([import('../operations.ts'), import('../ops/execution-prerequisites.ts')]);
  return operations.filter(op => !op.localOnly && (op.scope === 'read' || op.scope === 'write') && !addedOnlyByName(op.name) &&
    (op.requiredScopes ?? []).every(scope => follow && scope === 'skills_member_self')).map(op => op.name).sort();
}
