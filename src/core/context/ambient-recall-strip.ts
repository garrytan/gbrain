/**
 * #8586: strip session-start ambient-recall pull blocks (<gbrain_recall>...</gbrain_recall>
 * and <gbrain_turn_context>...</gbrain_turn_context>) from the first user turn (and .wb-
 * writeback files) before corpus extraction so pulled facts are never re-extracted into
 * memory as newly stated facts.
 */
import { corpusTextForExtraction, parseWbFileName } from './corpus-segments.ts';


export const AMBIENT_RECALL_OPEN_TAG = '<gbrain_recall>';
export const AMBIENT_RECALL_CLOSE_TAG = '</gbrain_recall>';
const SESSION_START_PULL_BLOCK_RE = /<(gbrain_recall|gbrain_turn_context)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;

/** Strips <gbrain_recall> and <gbrain_turn_context> wrapper blocks from a single turn text. */
export function stripSessionStartPullBlock(text: string): string {
  if (!text) return text;
  const stripped = text.replace(SESSION_START_PULL_BLOCK_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  return stripped;
}

function stripFirstUserTurnPullBlocks(text: string): string {
  const firstUserRe = /(^|\n)(\[user\])\s*([\s\S]*?)(?=\n\[(?:user|assistant|tool|system)\]|$)/;
  return text.replace(firstUserRe, (full, lead: string, role: string, body: string) => {
    if (!/<(gbrain_recall|gbrain_turn_context)(?:\s|>)/i.test(body)) return full;
    const cleaned = stripSessionStartPullBlock(body);
    return cleaned ? `${lead}${role} ${cleaned}` : lead;
  });
}

/** Calls corpusTextForExtraction and strips session-start ambient-recall pull blocks (#8586). */
export function extractableCorpusText(
  fileName: string,
  raw: string,
  opts?: Parameters<typeof corpusTextForExtraction>[2],
): string {
  const base = corpusTextForExtraction(fileName, raw, opts);
  if (!/<(gbrain_recall|gbrain_turn_context)(?:\s|>)/i.test(base)) return base;
  if (parseWbFileName(fileName)) return stripSessionStartPullBlock(base);
  return stripFirstUserTurnPullBlocks(base).trim();
}
