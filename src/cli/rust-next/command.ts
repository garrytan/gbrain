/** `gbrain query` on the opt-in rust-next engine. The command line on the brain's own machine is the local caller; `--as` narrows it to one member. */
import type { GBrainConfig } from '../../core/config.ts';
import { configureGateway } from '../../core/ai/gateway.ts';
import { buildGatewayConfig } from '../../core/ai/build-gateway-config.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { noticesOf, runRustNextQuery, type QueryRow } from './query.ts';
import { opError } from '../../core/ops/contract.ts';
import { searchCostSnapshot, withSearchCost } from '../../core/search/search-cost.ts';
import { searchTimingsDocument, searchTimingsLine } from '../search-timings.ts';
import { writeStdoutFinal } from '../../core/cli-force-exit.ts';

function line(r: QueryRow): string {
  const c = r.citation as { source: string; revision: string; part: string | null; bytes: [number, number] | null };
  const at = c.bytes ? ` ${c.part} ${c.bytes[0]}-${c.bytes[1]}` : '';
  const text = r.chunk_text.replace(/\s+/g, ' ').trim();
  return `[${r.score.toFixed(4)}] [${c.source}] ${r.slug} @${c.revision.slice(0, 12)}${at} -- ${text.length > 100 ? `${text.slice(0, 100)}…` : text}`;
}

/** Any other operation is refused by name. */
export async function runRustNextOperation(name: string, config: GBrainConfig, params: Record<string, unknown>, o: { as?: string; room?: string; explain?: boolean }, enforced: boolean): Promise<void> {
  if (name !== 'query') throw rustNextRefusal(`\`${name}\``);
  if (enforced) throw rustNextRefusal('GBRAIN_ENFORCED_MEMBER');
  if (o.room !== undefined) throw rustNextRefusal('--room');
  const { json, ...asked } = params;
  configureGateway(buildGatewayConfig(config));
  const answer = await withSearchCost(async () => {
    const got = await runRustNextQuery(config, o.as === undefined ? { local: true } : { member: o.as }, { ...asked, ...(o.explain ? { explain: true } : {}) });
    return { ...got, cost: searchCostSnapshot() };
  });
  const { rows, meta, callerKnown, timings, cost } = answer;
  if (o.as !== undefined && !callerKnown) throw opError('invalid_params', `There is no enabled member "${o.as}" in this brain.`, 'Name an enabled member. Only one can be previewed.');
  for (const notice of noticesOf(answer)) process.stderr.write(`${notice}\n`);
  if (json === true) {
    // As on the other engines: the bare rows, or with --timings a document that has room for the rest.
    const document = searchTimingsDocument(rows, { timings, cost });
    return writeStdoutFinal(`${JSON.stringify(Array.isArray(document) ? document : { ...(document as object), _meta: { retrieval: meta } }, null, 2)}\n`);
  }
  process.stderr.write(searchTimingsLine({ timings, cost }));
  await writeStdoutFinal(rows.length > 0 ? `${rows.map(line).join('\n')}\n` : `No results.${meta.finished ? '' : ' The search did not finish.'}\n`);
}
