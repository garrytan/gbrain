/**
 * Messages other agents sent are set aside from a parsed Claude Code session (#12768), so a scan of the kept turns never
 * sees the label one of them put on a secret. This scrubs, in the turns, each secret such a message identifies.
 */
import type { WindowTurn } from '../context/entity-salience.ts';

/**
 * `turns` with every secret the set-aside `relayed` messages identify replaced; the same array when there is none. When the
 * scanner cannot load, the turns come back as they are: the caller scans them again before writing and reports that itself.
 */
export async function scrubRelayedSecrets(turns: WindowTurn[], relayed: readonly string[] | undefined, opts: { highEntropy?: boolean } = {}): Promise<WindowTurn[]> {
  if (!relayed?.length) return turns;
  const scan = await import('../secret-scan.ts').catch(() => null);
  if (!scan) return turns;
  const echoValues = new Map<string, string>();
  for (const text of relayed) scan.planRedaction(text, { ...opts, echoValues });
  if (!echoValues.size) return turns;
  return turns.map(turn => ({ ...turn, text: scan.applyRedaction({ redactions: [], echoValues, text: turn.text, claimed: [] }) }));
}
