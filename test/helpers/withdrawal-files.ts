/** What the tests of forgotten facts in Git share: a brain whose checkout has one commit, facts without a file, and withdrawal files another clone committed. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { serializeWithdrawal, withdrawalPath, type FiledWithdrawal } from '../../src/core/facts/withdrawal-files.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { maintenanceAttribution } from '../../src/core/persistence/attribution.ts';
import { withCoordinatedWrite } from '../../src/core/persistence/context.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { durableGitRepo, git } from './git-publication.ts';

export const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };
export const strict = (engine: BrainEngine) => engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
export const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<Record<string, any>>;
export const person = (name: string, extra = '') => `---\ntype: person\ntitle: ${name}\n${extra}---\n\nFictional.\n`;
export const filed = (root: string) => git(root, 'ls-tree', '-r', '--name-only', 'HEAD', '--', '.gbrain/withdrawals').split('\n').filter(Boolean);
export const subjects = (root: string) => filed(root).map(path => JSON.parse(/subject: (.*)/.exec(git(root, 'show', `HEAD:${path}`))![1]!) as string).sort();
export const sync = (engine: BrainEngine) => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true });
export const ledger = (engine: BrainEngine) => engine.executeRaw<{ subject: string }>(`SELECT subject FROM fact_withdrawals WHERE source_id='default' ORDER BY subject`).then(rows => rows.map(row => row.subject));

/** A fact with no row in any file; with `conversation`, one that extraction made from that page. */
export async function databaseOnlyFact(engine: BrainEngine, fact: string, entity: string, conversation: string | null = null, row = 1): Promise<number> {
  const attribution = await maintenanceAttribution(engine);
  const [saved] = await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw<{ id: number }>(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num)
     VALUES ('default', $1, $2, 'fact', 'world', $3, $4, $5) RETURNING id`,
    [entity, fact, conversation ? 'cli:extract-conversation-facts' : 'chat', conversation, conversation ? row : null]), attribution));
  return Number(saved!.id);
}

export const entry = async (engine: BrainEngine, claim: string, subject: string): Promise<FiledWithdrawal> => ({ visibility: 'world', subject, withdrawn_on: '2026-01-02',
  fact_hash: (await engine.executeRaw<{ hash: string }>('SELECT gbrain_fact_fingerprint($1) AS hash', [claim]))[0]!.hash });

/** A withdrawal row whose fact is still there, as a forget before the upgrade left it. */
export async function oldWithdrawal(engine: BrainEngine, claim: string, subject: string, page: string | null = null, row = 1): Promise<string> {
  const id = await databaseOnlyFact(engine, claim, subject, page, row);
  const attribution = await maintenanceAttribution(engine);
  await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw('UPDATE facts SET expired_at=now() WHERE id=$1', [id]), attribution));
  const { fact_hash } = await entry(engine, claim, subject);
  await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at) VALUES ('default','world',$1,$2,'2026-01-02T10:00:00Z')`, [subject, fact_hash]);
  return fact_hash;
}

export function commitEntry(root: string, withdrawal: FiledWithdrawal, path = withdrawalPath(withdrawal)): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), serializeWithdrawal(withdrawal));
  git(root, 'add', '--', path);
  git(root, 'commit', '-qm', 'a forgotten fact from another clone');
}
