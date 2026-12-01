/**
 * The public copy of a live-recall task scorecard. gbrain-evals is public, and its committed scorecards don't show what
 * a run cost (R79), private box export counts/sizes/hashes (R34/R87), or internal bot/box names (R34/R99), so this
 * drops the run's cap fields, the run's cost totals, each cell's spend, export_file_count/export_bytes/export_sha256,
 * and legacy box-name labels while keeping each cell's answer cost per correct answer and export_deleted. The full
 * scorecard stays private, named by its hash.
 *
 *   bun eval/runner/live-recall/redact-scorecard.ts <scorecard.json> <scorecard.md> <out dir>
 *
 * The box's Markdown must equal what this repository renders from the JSON, so the public Markdown is the box's own
 * with the spend column, cost paragraph, private export metadata and legacy box labels taken out. Both public files
 * pass the same checks as the originals.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderTaskMarkdown, secondJudgeArmsLabel, validateTaskScorecard } from './task-scorecard.ts';

const RUN_SPEND = ['budget_usd', 'final_cap_usd', 'cap_extensions'];
const EXPORT_PRIVATE = ['export_file_count', 'export_bytes', 'export_sha256'] as const;
const KEPT = 'answer_cost_per_correct_usd';
const CELL_TABLE = '## Every cell';
const PER_CORRECT_TABLE = '## Primary models, paraphrase form';
export const PUBLIC_NOTE = "Public copy: the run's cap, its cost totals and each cell's spend are removed by `eval/runner/live-recall/redact-scorecard.ts`; each cell's answer cost per correct answer is kept.";

const spendKeys = (value: unknown, path = '$'): string[] => {
  if (Array.isArray(value)) return value.flatMap((v, i) => spendKeys(v, path + '[' + i + ']'));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => [...((k.endsWith('_usd') && k !== KEPT) || RUN_SPEND.includes(k) ? [path + '.' + k] : []), ...spendKeys(v, path + '.' + k)]);
};

const privateExportKeys = (value: unknown, path = '$'): string[] => {
  if (Array.isArray(value)) return value.flatMap((v, i) => privateExportKeys(v, path + '[' + i + ']'));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => [...((EXPORT_PRIVATE as readonly string[]).includes(k) ? [path + '.' + k] : []), ...privateExportKeys(v, path + '.' + k)]);
};

export function redactTaskScorecard(card: any): any {
  const out = structuredClone(card);
  if (out.run && typeof out.run === 'object') {
    for (const k of RUN_SPEND) delete out.run[k];
    for (const k of EXPORT_PRIVATE) delete out.run[k];
  }
  delete out.cost;
  for (const k of EXPORT_PRIVATE) delete out[k];
  if (out.custody && typeof out.custody === 'object') {
    for (const k of EXPORT_PRIVATE) delete out.custody[k];
  }
  for (const byArm of Object.values<any>(out.cells ?? {})) {
    for (const byModel of Object.values<any>(byArm)) {
      for (const c of Object.values<any>(byModel)) delete c.cost_usd;
    }
  }
  const left = spendKeys(out);
  if (left.length) throw new Error('spend left in the public scorecard at ' + left.join(', '));
  const exportLeft = privateExportKeys(out);
  if (exportLeft.length) throw new Error('private export metadata left in the public scorecard at ' + exportLeft.join(', '));
  if (/wintermute/i.test(JSON.stringify(out))) throw new Error('box name left in the public scorecard');
  validateTaskScorecard(out);
  return out;
}

export function redactTaskMarkdown(md: string, card?: { run?: Record<string, unknown>; cells?: Record<string, unknown> }): string {
  const out: string[] = [];
  let section = '';
  let dropCostCol = false;
  const secondArms = card ? secondJudgeArmsLabel(card.run ?? {}, card.cells) : null;
  for (const rawLine of md.split('\n')) {
    let line = rawLine;
    if (line.startsWith('## ')) {
      section = line;
      dropCostCol = false;
    }
    if (line.startsWith('Model calls ')) { if (out.at(-1) === '') out.pop(); continue; }
    if (section === CELL_TABLE && line.startsWith('|')) {
      if (/\|\s*Answer cost\s*\|$/.test(line)) dropCostCol = true;
      if (dropCostCol) { out.push(line.replace(/[^|]*\|$/, '')); continue; }
    }
    if (line === '## Judges and cost') line = '## Judges';
    if (secondArms !== null && line.startsWith('Second judge (claude-opus-5-5 on particle-1 rows of ')) {
      if (secondArms === 'none' && /^Second judge \(claude-opus-5-5 on particle-1 rows of [^)]+, paraphrase\): 0 of 0 agree on correct, kappa n\/a\./.test(line)) {
        line = line.replace(
          /^Second judge \(claude-opus-5-5 on particle-1 rows of [^)]+, paraphrase\): 0 of 0 agree on correct, kappa n\/a\./,
          'Second judge: not run.',
        );
      } else if (secondArms !== 'none') {
        line = line.replace(
          /^Second judge \(claude-opus-5-5 on particle-1 rows of [^)]+, paraphrase\):/,
          'Second judge (claude-opus-5-5 on particle-1 rows of ' + secondArms + ', paraphrase):',
        );
      }
    }
    line = line.replace(/Wintermute audit:/gi, 'Owner audit:').replace(/\bWintermute\b/gi, 'owner');
    if (line.startsWith('Custody:')) {
      line = line.replace(
        /;\s*grep export\s+(?:\d+|null)\s+files\s+\((?:\d+|null)\s+bytes,\s*sha256\s+(?:[0-9a-f]+|null),\s*deleted\s+(true|false|null)\)/gi,
        '; grep export deleted $1',
      );
    }
    if (line.startsWith('Public copy:')) line = PUBLIC_NOTE;
    out.push(line);
  }
  if (!out.some(l => l.startsWith('Public copy:'))) out.splice(2, 0, PUBLIC_NOTE, '');
  section = '';
  for (const line of out) {
    if (line.startsWith('## ')) section = line;
    if (line.includes('$') && section !== PER_CORRECT_TABLE) throw new Error('a dollar figure is left outside the cost-per-correct table: ' + line.slice(0, 40));
    if (/wintermute/i.test(line)) throw new Error('box name left in the public scorecard markdown: ' + line.slice(0, 40));
    if (EXPORT_PRIVATE.some(k => line.includes(k))) throw new Error('private export metadata left in the public scorecard markdown: ' + line.slice(0, 40));
    if (line.startsWith('Custody:') && /grep export\s+(?:\d+|null)\s+files|\bbytes,\s*sha256\b/i.test(line)) {
      throw new Error('private export metadata left in the Custody line: ' + line.slice(0, 60));
    }
  }
  return out.join('\n');
}

/** Normalize only the two known pre-patch static renderer labels (Wintermute audit + hardcoded B, C and D arms) before strict Markdown verification. */
function normalizeLegacyRendererLabels(md: string, card: { run?: Record<string, unknown>; cells?: Record<string, unknown> }): string {
  const secondArms = secondJudgeArmsLabel(card.run ?? {}, card.cells);
  return md.split('\n').map(line => {
    let next = line.replace(/Wintermute audit:/gi, 'Owner audit:');
    if (next.startsWith('Second judge (claude-opus-5-5 on particle-1 rows of B, C and D, paraphrase):')) {
      if (secondArms === 'none' && next.startsWith('Second judge (claude-opus-5-5 on particle-1 rows of B, C and D, paraphrase): 0 of 0 agree on correct, kappa n/a.')) {
        next = next.replace(
          'Second judge (claude-opus-5-5 on particle-1 rows of B, C and D, paraphrase): 0 of 0 agree on correct, kappa n/a.',
          'Second judge: not run.',
        );
      } else if (secondArms !== 'none') {
        next = next.replace(
          'Second judge (claude-opus-5-5 on particle-1 rows of B, C and D, paraphrase):',
          'Second judge (claude-opus-5-5 on particle-1 rows of ' + secondArms + ', paraphrase):',
        );
      }
    }
    return next;
  }).join('\n');
}

export function redactScorecardFiles(jsonPath: string, mdPath: string, outDir: string): {
  sourceJsonSha: string;
  sourceMdSha: string;
  publicJsonSha: string;
  publicMdSha: string;
} {
  const text = readFileSync(jsonPath, 'utf8'), boxMd = readFileSync(mdPath, 'utf8');
  const card = JSON.parse(text);
  validateTaskScorecard(card);
  const redactedCard = redactTaskScorecard(card);
  const expectedMd = card.cost != null
    ? renderTaskMarkdown(card)
    : redactTaskMarkdown(renderTaskMarkdown(redactedCard), redactedCard);
  if (normalizeLegacyRendererLabels(boxMd, card) !== expectedMd) {
    throw new Error('the Markdown is not what this repository renders from the JSON');
  }
  const md = redactTaskMarkdown(boxMd, redactedCard);
  const json = JSON.stringify(redactedCard, null, 2) + '\n';
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'scorecard.json'), json);
  writeFileSync(join(outDir, 'scorecard.md'), md);
  const sha = (t: string) => createHash('sha256').update(t).digest('hex');
  return {
    sourceJsonSha: sha(text),
    sourceMdSha: sha(boxMd),
    publicJsonSha: sha(json),
    publicMdSha: sha(md),
  };
}

if (import.meta.main) {
  const [jsonPath, mdPath, outDir] = process.argv.slice(2);
  if (!jsonPath || !mdPath || !outDir) { console.error('usage: redact-scorecard.ts <scorecard.json> <scorecard.md> <out dir>'); process.exit(2); }
  try {
    const shas = redactScorecardFiles(jsonPath, mdPath, outDir);
    console.log([
      'source scorecard.json ' + shas.sourceJsonSha,
      'source scorecard.md ' + shas.sourceMdSha,
      'public scorecard.json ' + shas.publicJsonSha,
      'public scorecard.md ' + shas.publicMdSha,
    ].join('\n'));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
