/**
 * One install record covers every app `gbrain bootstrap harness` connects. A run for one app (`--harness codex`) works
 * on that app's part of the record only; the parts of the other apps go back unchanged each time the record is written,
 * so nothing of theirs is unwired and no token they use is revoked. `--harness all` and `--remove` cover every app (#13725).
 */
import type { HarnessReceipt, HarnessTarget } from './format.ts';

type App = HarnessTarget['host'];
type Tokens = NonNullable<HarnessReceipt['harness_tokens']>;

export const LABEL: Record<App, string> = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'opencode' };

export interface OtherApps {
  targets: HarnessReceipt['targets'];
  tokens: Tokens;
  skills: NonNullable<HarnessReceipt['shared_skills']>;
  apps: NonNullable<HarnessReceipt['apps']>;
  /** Earlier token ids that stay on the record because one of these apps may still use them. */
  previousIds: string[];
  /** What the run tells the user about them. */
  note: string;
}

/** The record as one app was connected: a later run for another app can name another server, source or skills choice. */
export function recordFor(record: HarnessReceipt, app: App): HarnessReceipt {
  const own = record.apps?.[app];
  return own ? { ...record, source_pinned: undefined, source_named: undefined, skills_policy: undefined, ...own } : record;
}

/** The entries of the apps whose skills choice differs from the one the record names for the whole run. */
export function otherChoices(record: HarnessReceipt, apps: App[]): HarnessReceipt['apps'] {
  if (!apps.length) return undefined;
  const { url, source_id, source_named, source_pinned, skills_policy } = record;
  const entry = { url, source_id, ...(source_named === undefined ? {} : { source_named }), ...(source_pinned === false ? { source_pinned } : {}), skills_policy: skills_policy === 'follow' ? 'memory-only' as const : 'follow' as const };
  return Object.fromEntries(apps.map(app => [app, entry]));
}

const mintedIds = (record: HarnessReceipt): string[] => [...new Set([
  ...(record.token.previous_ids ?? []), ...(record.token.minted && record.token.id ? [record.token.id] : []),
  ...Object.values(record.harness_tokens ?? {}).flatMap(t => t.minted && t.id ? [t.id] : []),
])];

/**
 * Split the record for a run: `prior` is the part it may change, `others` what it leaves alone (null for `all`), and
 * `previousIds` the earlier minted tokens it revokes once its own token works. While the connection of another app is
 * not confirmed that app may be back on any earlier token, so none is revoked.
 */
export function splitRecord(record: HarnessReceipt | null, harness: App | 'all'): { prior: HarnessReceipt | null; others: OtherApps | null; previousIds: string[] } {
  if (!record) return { prior: null, others: null, previousIds: [] };
  const ids = mintedIds(record);
  const isOther = ({ host }: { host: App }) => harness !== 'all' && host !== harness;
  const targets = record.targets.filter(isOther), skills = (record.shared_skills ?? []).filter(isOther);
  if (harness === 'all' || targets.length + skills.length === 0) return { prior: record, others: null, previousIds: ids };

  const mcp = targets.filter(t => t.kind === 'mcp');
  const tokens: Tokens = {}, apps: OtherApps['apps'] = {};
  for (const app of new Set([...targets, ...skills].map(({ host }) => host))) {
    // A record from before one token per app names one token for all of them.
    const token = record.harness_tokens ? record.harness_tokens[app] : mcp.some(t => t.host === app) ? record.token : undefined;
    if (token) tokens[app] = { ...(token.id ? { id: token.id } : {}), minted: token.minted, name: token.name };
    const { url, source_id, source_pinned, source_named, skills_policy } = recordFor(record, app);
    apps[app] = { url, source_id, ...(source_named === undefined ? {} : { source_named }), ...(source_pinned === false ? { source_pinned } : {}), ...(skills_policy ? { skills_policy } : {}) };
  }
  const current = new Set(Object.values(tokens).flatMap(t => t.id ? [t.id] : []));
  const enrolled = new Set(skills.filter(entry => !entry.status.startsWith('left')).map(entry => entry.token_id));
  const unconfirmed = mcp.filter(t => t.state !== 'confirmed').map(t => LABEL[t.host]);
  const kept = ids.filter(id => unconfirmed.length > 0 || current.has(id) || enrolled.has(id));
  return {
    prior: {
      ...recordFor(record, harness), targets: record.targets.filter(t => !isOther(t)), shared_skills: record.shared_skills?.filter(entry => !isOther(entry)),
      ...(record.harness_tokens ? { harness_tokens: record.harness_tokens[harness] ? { [harness]: record.harness_tokens[harness] } : {} } : {}),
    },
    others: {
      targets, tokens, skills, apps, previousIds: kept.filter(id => !current.has(id)),
      note: `This run is only for ${LABEL[harness]}: ${Object.keys(apps).map(app => LABEL[app as App]).join(' and ')} stay${Object.keys(apps).length > 1 ? '' : 's'} as connected before.` +
        (unconfirmed.length ? ` The connection of ${unconfirmed.join(' and ')} is not confirmed, so no earlier token is revoked; \`gbrain bootstrap harness\` finishes it.` : ''),
    },
    previousIds: ids.filter(id => !kept.includes(id)),
  };
}

/** The whole record to write: this run's part and the parts of the apps it leaves alone. */
export function joinRecord(run: HarnessReceipt, others: OtherApps | null): HarnessReceipt {
  if (!others) return run;
  const { previous_ids, ...token } = run.token;
  const previous = [...new Set([...(previous_ids ?? []), ...others.previousIds])];
  return {
    ...run, token: { ...token, ...(previous.length ? { previous_ids: previous } : {}) }, harness_tokens: { ...others.tokens, ...run.harness_tokens },
    shared_skills: [...others.skills, ...(run.shared_skills ?? [])], targets: [...others.targets, ...run.targets], apps: others.apps,
  };
}
