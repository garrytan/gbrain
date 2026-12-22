/** Invented page content shared by the scenarios, the model and the extraction stub. */

export interface FactRow { claim: string; visibility: 'world' | 'private' }

const HEADER = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |';
const RULE = '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|';
export const FACTS_BEGIN = '<!--- gbrain:facts:begin -->';
export const FACTS_END = '<!--- gbrain:facts:end -->';

export function factsTable(rows: FactRow[]): string {
  return ['## Facts', '', FACTS_BEGIN, HEADER, RULE,
    ...rows.map((r, i) => `| ${i + 1} | ${r.claim} | fact | 1.0 | ${r.visibility} | medium | 2026-01-05 |  | invented | |`),
    FACTS_END].join('\n');
}

export const TAKES_BEGIN = '<!--- gbrain:takes:begin -->';
export const TAKES_END = '<!--- gbrain:takes:end -->';
export function takesTable(claim: string): string {
  return ['## Takes', '', TAKES_BEGIN, '| # | claim | kind | who | weight | since | source |', '|---|-------|------|-----|--------|-------|--------|',
    `| 1 | ${claim} | take | world | 0.5 | 2026-01 | invented |`, TAKES_END].join('\n');
}

export function page(fields: Record<string, string>, body: string): string {
  return ['---', ...Object.entries(fields).map(([k, v]) => `${k}: ${v}`), '---', '', body, ''].join('\n');
}

/** A sentence the extraction stub turns into one fact. */
export const claimLine = (entity: string, claim: string) => `Claim about ${entity}: ${claim}`;

export function claimsIn(text: string): { entity: string; claim: string }[] {
  return [...text.matchAll(/^Claim about (.+?): (.+)$/gm)].map(m => ({ entity: m[1], claim: m[2] }));
}

/** Slug of a page file: its path without the extension. */
export const slugOf = (path: string) => path.replace(/\.md$/, '');
