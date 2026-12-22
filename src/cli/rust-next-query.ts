/** `gbrain query` on the opt-in rust-next engine. The command line on the brain's own machine is the local caller. */
import type { GBrainConfig } from '../core/config.ts';
import { configureGateway } from '../core/ai/gateway.ts';
import { buildGatewayConfig } from '../core/ai/build-gateway-config.ts';
import { rustNextRefusal } from '../core/rust-next/refusal.ts';
import { runRustNextQuery, type QueryRow } from '../core/rust-next/query.ts';
import { writeStdoutFinal } from '../core/cli-force-exit.ts';

function line(r: QueryRow): string {
  const c = r.citation as { source: string; revision: string; part: string | null; bytes: [number, number] | null };
  const at = c.bytes ? ` ${c.part} ${c.bytes[0]}-${c.bytes[1]}` : '';
  const text = r.chunk_text.replace(/\s+/g, ' ').trim();
  return `[${r.score.toFixed(4)}] [${c.source}] ${r.slug} @${c.revision.slice(0, 12)}${at} -- ${text.length > 100 ? `${text.slice(0, 100)}…` : text}`;
}

export async function runRustNextCliQuery(config: GBrainConfig, params: Record<string, unknown>, o: { asMember: boolean; room: boolean; explain: boolean }): Promise<void> {
  if (o.asMember) throw rustNextRefusal('`gbrain query` as a member; `gbrain serve --stdio-member <id>` answers as one');
  if (o.room) throw rustNextRefusal('--room');
  const { json, ...asked } = params;
  configureGateway(buildGatewayConfig(config));
  const { rows, meta } = await runRustNextQuery(config, { local: true }, { ...asked, ...(o.explain ? { explain: true } : {}) });
  const degraded = meta.degraded as Array<{ stage: string; reason: string }>;
  if (json === true) return writeStdoutFinal(`${JSON.stringify({ results: rows, _meta: { retrieval: meta } }, null, 2)}\n`);
  for (const d of degraded) process.stderr.write(`[gbrain degraded: ${d.stage} (${d.reason})] results may be missing\n`);
  await writeStdoutFinal(rows.length > 0 ? `${rows.map(line).join('\n')}\n` : `No results.${meta.complete ? '' : ' The search was not complete.'}\n`);
}
