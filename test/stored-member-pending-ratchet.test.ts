/**
 * Ratchet: every caller that publishes or admits a queued write passes `pending` to `authorizeWrite`.
 *
 * `authorizeWrite(engine, authority, operation, slug, lock, pending)` refuses a token or OAuth authority that records
 * no member only when `pending` is true (src/core/persistence/authority.ts, assertStoredMemberLive). A caller that
 * forgets the flag lets a memberless queued write publish, so the flag must not fail open quietly. This test reads
 * every `authorizeWrite(...)` call in src/ with the TypeScript parser and holds two lists:
 *
 *  - PENDING_SITES: the callers that admit or publish a queued write, with the exact 6th argument each passes.
 *  - PLAIN_BASELINE: per file, how many calls pass no 6th argument (after-commit work, repairs, maintenance and
 *    fresh admissions under a just-built authority, which records its member). The count may only go down.
 *
 * A new call with no 6th argument fails here until someone decides whether it publishes a queued write. If it does,
 * pass `pending` (true) and add it to PENDING_SITES; if it does not, raise that file's PLAIN_BASELINE entry.
 * test/stale-member-publication.test.ts pins the refusal on each publish path at run time.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const ROOT = join(import.meta.dir, '..');

/** The 6th argument each publishing or admitting caller passes, in source order. */
const PENDING_SITES: Record<string, string[]> = {
  // replayedAuthority (`true`), then authorizeStoredRequest's three checks (`pending`: not a receipt, not terminal).
  'src/core/persistence/authority.ts': ['true', 'pending', 'pending', 'pending'],
  // The journal's locked admission: one request, then a group.
  'src/core/persistence/journal.ts': ['true', 'true'],
  // The database-only write's locked check, before it commits.
  'src/core/persistence/database-write.ts': ['true'],
  // The page publication validate and the duplicate-slug check of a claimed queued write.
  'src/core/persistence/page-prepare.ts': ['true', 'true'],
  // The replay refusal check of a claimed deferred write.
  'src/core/persistence/refresh-barrier.ts': ['true'],
  // The shared-skill publication validate of a claimed queued write.
  'src/core/shared-skills/publication.ts': ['true'],
};

/** Calls with no 6th argument, per file: the most each file may hold. */
const PLAIN_BASELINE: Record<string, number> = {
  'src/commands/extract-timeline-db.ts': 2,
  'src/core/cycle/extract-facts.ts': 4,
  'src/core/cycle/extract-takes.ts': 2,
  'src/core/embed-facts.ts': 1,
  'src/core/extract-timeline-from-meetings.ts': 2,
  'src/core/facts/conversation-publication.ts': 2,
  'src/core/facts/conversation-relink.ts': 2,
  'src/core/facts/f6-incremental.ts': 1,
  'src/core/facts/owner-relink.ts': 1,
  'src/core/facts/subject-infer-write.ts': 1,
  'src/core/generations/managed-retire.ts': 3,
  'src/core/people/moves.ts': 2,
  'src/core/persistence/atom-maintenance.ts': 10,
  // submissionAuthority's check of the authority it just built, which records the member.
  'src/core/persistence/authority.ts': 1,
  'src/core/persistence/connector-sync.ts': 1,
  'src/core/persistence/effect-facts.ts': 1,
  'src/core/persistence/effect-retry.ts': 4,
  'src/core/persistence/facts-maintenance.ts': 6,
  'src/core/persistence/facts-prepare.ts': 1,
  'src/core/persistence/memory-proposals.ts': 1,
  'src/core/persistence/prepared-maintenance.ts': 1,
  'src/core/persistence/sync-authority.ts': 1,
  'src/core/repair/agent-session-facts.ts': 2,
  'src/core/repair/atoms-restore.ts': 2,
  'src/core/repair/captured-facts.ts': 2,
  'src/core/repair/conversation-labels.ts': 2,
  'src/core/repair/extractor-facts.ts': 2,
  'src/core/repair/ghost-pages.ts': 2,
  'src/core/repair/legacy-twins.ts': 2,
  'src/core/repair/moved-pages.ts': 2,
  'src/core/repair/open-facts.ts': 2,
  'src/core/repair/origin-twins.ts': 2,
  'src/core/repair/purged-page-facts.ts': 2,
  'src/core/repair/redacted-facts.ts': 2,
  'src/core/repair/stale-atoms.ts': 2,
  'src/core/repair/take-supersession.ts': 2,
  'src/core/repair/unwithdrawn-facts.ts': 2,
  'src/core/repair/visibility.ts': 2,
  'src/core/shared-skills/publication.ts': 2,
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}

type Scan = { plain: Record<string, number>; pending: Record<string, string[]>; strayReferences: string[]; aliases: string[] };

function scan(): Scan {
  const result: Scan = { plain: {}, pending: {}, strayReferences: [], aliases: [] };
  for (const file of sourceFiles(join(ROOT, 'src'))) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('authorizeWrite')) continue;
    const rel = relative(ROOT, file);
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const where = (node: ts.Node) => `${rel}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;
    const visit = (node: ts.Node): void => {
      if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
        if ((node.propertyName?.text ?? node.name.text) === 'authorizeWrite' && node.name.text !== 'authorizeWrite') result.aliases.push(where(node));
        return;
      }
      // `const { authorizeWrite } = await import(...)` binds the same name; a renamed binding is an alias.
      if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
        const imported = node.propertyName && ts.isIdentifier(node.propertyName) ? node.propertyName.text : node.name.text;
        if (imported === 'authorizeWrite' && node.name.text !== 'authorizeWrite') result.aliases.push(where(node));
        if (imported === 'authorizeWrite') return;
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
        if (name === 'authorizeWrite') {
          const flag = node.arguments[5];
          if (flag) (result.pending[rel] ??= []).push(flag.getText(sf));
          else result.plain[rel] = (result.plain[rel] ?? 0) + 1;
          node.arguments.forEach(visit);
          return;
        }
      }
      if (ts.isIdentifier(node) && node.text === 'authorizeWrite') {
        const parent = node.parent;
        const declared = ts.isFunctionDeclaration(parent) && parent.name === node;
        if (!declared) result.strayReferences.push(where(node));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return result;
}

describe('stored-member pending ratchet', () => {
  const found = scan();

  test('the scan finds the authorizeWrite calls it judges', () => {
    expect(Object.keys(found.plain).length).toBeGreaterThan(20);
    expect(Object.keys(found.pending).length).toBe(Object.keys(PENDING_SITES).length);
  });

  test('every caller that admits or publishes a queued write passes pending', () => {
    expect(found.pending).toEqual(PENDING_SITES);
  });

  test('no file adds an authorizeWrite call without deciding on pending', () => {
    const over = Object.entries(found.plain)
      .filter(([file, count]) => count > (PLAIN_BASELINE[file] ?? 0))
      .map(([file, count]) => `${file}: ${count} calls pass no pending flag (allowed ${PLAIN_BASELINE[file] ?? 0})`);
    expect(over).toEqual([]);
  });

  test('authorizeWrite is only called, never renamed or passed as a value', () => {
    expect({ aliases: found.aliases, strayReferences: found.strayReferences }).toEqual({ aliases: [], strayReferences: [] });
  });

  test('authorizeStoredRequest derives pending from the row, and the member check honors it', () => {
    // test-reads-source-ok[structural]: no runtime probe can show that every stored-request path derives the flag from the row; the pins above prove the behavior.
    const authority = readFileSync(join(ROOT, 'src/core/persistence/authority.ts'), 'utf8');
    expect(authority.split('const pending = opts.receipt !== true && !isTerminal(row);').length - 1).toBe(1);
    expect(authority.split('if (!pending) return;').length - 1).toBe(1);
  });
});
