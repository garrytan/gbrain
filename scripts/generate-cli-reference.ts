#!/usr/bin/env bun
/**
 * Generate docs/CLI_REFERENCE.md from docs/contracts/public-surface.json.
 *
 *   bun scripts/generate-cli-reference.ts           write docs/CLI_REFERENCE.md
 *   bun scripts/generate-cli-reference.ts --check   read-only: exit 1 when committed doc is stale
 *
 * Deterministic and config-independent: no timestamps, stable ASCII sorting.
 * Every command, flag, contracted --json field, config-key namespace count, and
 * exit-code group comes directly from docs/contracts/public-surface.json,
 * enriched with one-line summaries from OPERATION_MANIFEST, curated CLI help
 * specs, and src/cli/top-help.ts.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { MANIFEST, type PublicSurface } from './build-public-surface.ts';
import { shownLine } from './lib/check-shown.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import { CLI_COMMANDS } from '../src/cli/command-table.ts';

export const CLI_REFERENCE_PATH = 'docs/CLI_REFERENCE.md';

export interface CliCommandMetadata {
  summary: string;
  aliasOf?: string;
}

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeCell(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
}

function codeSpan(text: string): string {
  if (!text.includes('`')) return '`' + text + '`';
  const maxRun = Math.max(...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(maxRun + 1);
  const needsPad = text.startsWith('`') || text.endsWith('`');
  return needsPad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function cleanSentence(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  // Split at the first sentence terminator not preceded by an abbreviation like e.g. or i.e.
  for (let i = 0; i < oneLine.length - 1; i++) {
    const ch = oneLine[i];
    if ((ch === '.' || ch === '!' || ch === '?') && oneLine[i + 1] === ' ') {
      const before = oneLine.slice(0, i + 1);
      if (/(?:e\.g|i\.e|vs|etc)\.$/i.test(before)) continue;
      const openParens = (before.match(/\(/g) ?? []).length;
      const closeParens = (before.match(/\)/g) ?? []).length;
      if (openParens > closeParens) continue;
      return before.trim();
    }
  }
  return oneLine;
}

function splitTopHelpLine(line: string): { verb: string; rest: string; desc: string } | null {
  const twoSpace = line.match(/^  ([a-z][a-z0-9-]*)(?:\s+([^\n]*?))?\s{2,}(.+)$/);
  if (twoSpace) {
    return { verb: twoSpace[1], rest: (twoSpace[2] ?? '').trim(), desc: twoSpace[3].trim() };
  }
  // Long command usage lines (e.g. export, transcripts, report, guests, reindex-code, jobs supervisor)
  // sometimes leave only a single space before the column-36+ description.
  const singleSpace = line.match(/^  ([a-z][a-z0-9-]*)\s+(.+)$/);
  if (!singleSpace) return null;
  const verb = singleSpace[1];
  const tail = singleSpace[2];
  const usageEnd = tail.match(/^((?:(?:\[[^\]]*\]|<[^>]*>|--?[a-z0-9-]+|\.\.\.|[a-z][a-z0-9|-]*)\s+)+)([A-Z0-9].+|v\d.+)$/);
  if (usageEnd && usageEnd[1].length + verb.length + 3 >= 34) {
    return { verb, rest: usageEnd[1].trim(), desc: usageEnd[2].trim() };
  }
  return null;
}

function extractTopHelpBody(source: string): string {
  const startMarker = 'console.log(`';
  const start = source.indexOf(startMarker);
  if (start < 0) return '';
  const bodyStart = start + startMarker.length;
  const end = source.indexOf('`);', bodyStart);
  if (end < 0) return '';
  return source
    .slice(bodyStart, end)
    .replace(/\\`/g, '`')
    .replace(/\\\$/g, '$');
}

function parseTopHelpSummaries(root: string): {
  exact: Map<string, string>;
  subcommands: Map<string, string[]>;
  subcommandDescriptions: Map<string, string[]>;
} {
  const exact = new Map<string, string>();
  const subcommands = new Map<string, string[]>();
  const subcommandDescriptions = new Map<string, string[]>();
  const topHelpPath = join(root, 'src/cli/top-help.ts');
  if (!existsSync(topHelpPath)) return { exact, subcommands, subcommandDescriptions };
  const body = extractTopHelpBody(readFileSync(topHelpPath, 'utf8'));
  if (!body) return { exact, subcommands, subcommandDescriptions };
  const rawLines = body.split('\n');

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    let parsed = splitTopHelpLine(line);

    // Handle wrapped entries where usage occupies line i and the description starts indented on line i+1
    // (e.g. setup claude-code|codex, telemetry, reindex-search-vector).
    if (!parsed) {
      const wrappedHead = line.match(/^  ([a-z][a-z0-9-]*)(?:\s+(.+))?$/);
      if (wrappedHead && i + 1 < rawLines.length && /^\s{25,}\S/.test(rawLines[i + 1])) {
        const nextTrim = rawLines[i + 1].trim();
        if (!nextTrim.startsWith('[') && !nextTrim.startsWith('--')) {
          parsed = { verb: wrappedHead[1], rest: (wrappedHead[2] ?? '').trim(), desc: nextTrim };
          i++;
        }
      }
    }
    if (!parsed) continue;

    const { verb, rest } = parsed;
    let desc = parsed.desc;
    if (!desc || desc.startsWith('--')) continue;

    // Join indented continuation lines that wrap the same description in top-help.ts.
    while (i + 1 < rawLines.length && /^\s{25,}\S/.test(rawLines[i + 1])) {
      const cont = rawLines[i + 1].trim();
      if (cont.startsWith('[') || cont.startsWith('--')) break;
      desc = `${desc} ${cont}`;
      i++;
    }

    const firstToken = rest.split(/\s+/)[0] ?? '';
    const isSubcmd = /^[a-z][a-z0-9|-]*$/.test(firstToken) && !firstToken.startsWith('-') && firstToken !== 'or';

    if (isSubcmd) {
      const cleaned = cleanSentence(desc);
      for (const sub of firstToken.split('|')) {
        const key = `${verb} ${sub}`;
        if (!exact.has(key)) exact.set(key, cleaned);
        const list = subcommands.get(verb) ?? [];
        if (!list.includes(sub)) list.push(sub);
        subcommands.set(verb, list);
      }
      const descList = subcommandDescriptions.get(verb) ?? [];
      if (!descList.includes(cleaned)) descList.push(cleaned);
      subcommandDescriptions.set(verb, descList);
    } else if (!exact.has(verb) && !rest.startsWith('--help')) {
      exact.set(verb, cleanSentence(desc));
    }
  }
  return { exact, subcommands, subcommandDescriptions };
}

export async function loadCliMetadata(root = resolve(import.meta.dir, '..')): Promise<Map<string, CliCommandMetadata>> {
  const meta = new Map<string, CliCommandMetadata>();

  for (const op of OPERATION_MANIFEST) {
    if (op.cliHints?.hidden || !op.cliHints?.name) continue;
    const summary = cleanSentence(op.description);
    meta.set(op.cliHints.name, { summary });
    for (const alias of op.cliHints.aliases ?? []) {
      meta.set(alias, { summary, aliasOf: op.cliHints.name });
    }
  }

  for (const record of CLI_COMMANDS) {
    if (!record.help || meta.has(record.name)) continue;
    const { help } = await record.help();
    meta.set(record.name, { summary: cleanSentence(help.summary) });
  }

  const { exact, subcommands, subcommandDescriptions } = parseTopHelpSummaries(root);
  for (const [cmd, summary] of exact) {
    if (!meta.has(cmd)) meta.set(cmd, { summary });
  }
  for (const [verb, subs] of subcommands) {
    if (!meta.has(verb) && subs.length > 0) {
      const shown = subs.slice(0, 6).join(', ');
      const suffix = subs.length > 6 ? `, +${subs.length - 6} more` : '';
      const descs = subcommandDescriptions.get(verb) ?? [];
      const summary = descs.length === 1
        ? `Subcommands: ${shown}${suffix} — ${descs[0]}`
        : `Subcommands: ${shown}${suffix}.`;
      meta.set(verb, { summary });
    }
  }

  // Fallback to non-hidden OPERATION_MANIFEST entries for commands without top-help or curated help.
  for (const op of OPERATION_MANIFEST) {
    if (op.cliHints?.hidden) continue;
    const kebab = op.name.replace(/_/g, '-');
    if (!meta.has(kebab) && CLI_COMMANDS.some((c) => c.name === kebab)) {
      meta.set(kebab, { summary: cleanSentence(op.description) });
    }
  }

  return meta;
}

export function renderCliReferenceMarkdown(
  surface: PublicSurface,
  metadata: ReadonlyMap<string, CliCommandMetadata> = new Map(),
): string {
  const commands = [...surface['cli-command']].sort(asciiCompare);
  const commandsLongestFirst = [...commands].sort((a, b) => b.length - a.length || asciiCompare(a, b));

  const flagsByCommand = new Map<string, string[]>();
  for (const entry of [...surface['cli-flag']].sort(asciiCompare)) {
    const matchedCmd = commandsLongestFirst.find(
      (cmd) => entry.startsWith(`${cmd} `) && entry.slice(cmd.length + 1).startsWith('-'),
    );
    if (!matchedCmd) {
      throw new Error(`Malformed or unmatched cli-flag entry in public-surface.json: ${entry}`);
    }
    const fl = entry.slice(matchedCmd.length + 1).trim();
    if (!/^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(fl)) {
      throw new Error(`Malformed flag token "${fl}" in public-surface.json entry: ${entry}`);
    }
    const list = flagsByCommand.get(matchedCmd) ?? [];
    list.push(fl);
    flagsByCommand.set(matchedCmd, list);
  }

  const jsonFields = [...surface['json-field']].sort(asciiCompare);
  const configKeys = [...surface['config-key']].sort(asciiCompare);
  const exitEntries = Object.entries(surface['exit-code']).sort(([a], [b]) => asciiCompare(a, b));

  const byLetter = new Map<string, string[]>();
  for (const cmd of commands) {
    const bare = cmd.replace(/^gbrain\s+/, '');
    const letter = bare[0]?.toUpperCase() ?? '#';
    const list = byLetter.get(letter) ?? [];
    list.push(cmd);
    byLetter.set(letter, list);
  }
  const letters = [...byLetter.keys()].sort(asciiCompare);

  const lines: string[] = [];
  lines.push('# CLI reference');
  lines.push('');
  lines.push('<!-- GENERATED FILE — do not edit by hand. -->');
  lines.push(`<!-- Source: ${MANIFEST}, src/core/operation-manifest.generated.ts, src/cli/command-table.ts, src/cli/top-help.ts -->`);
  lines.push('<!-- Regenerate: bun run build:cli-reference (or bun run regen:all) -->');
  lines.push('<!-- Freshness-guarded by bun run check:cli-reference (scripts/ci-doc-checks.sh and bun run verify). -->');
  lines.push('');
  lines.push(
    `Contracted CLI surface generated from [${codeSpan(MANIFEST)}](contracts/public-surface.json): ` +
    `**${commands.length} commands**, **${surface['cli-flag'].length} flags**, **${jsonFields.length} ${codeSpan('--json')} fields**, ` +
    `**${configKeys.length} config keys**, and **${exitEntries.length} registered error exit codes** ` +
    '(see [stability policy](STABILITY.md#what-stays-the-same-on-stable)).',
  );
  lines.push('');
  lines.push(
    'Run `gbrain <command> --help` for full usage, subcommands, and examples. ' +
    'For MCP tools, see [MCP tool reference](mcp/TOOL_REFERENCE.md) (starter surface) and ' +
    '[MCP tool catalog](TOOL_CATALOG.md) (full MCP catalog).',
  );
  lines.push('');
  lines.push('## Contents');
  lines.push('');
  lines.push(`- [Commands and flags](#commands-and-flags) (${letters.map((l) => `[${l}](#${l.toLowerCase()})`).join(' · ')})`);
  lines.push('- [Contracted JSON fields](#contracted-json-fields)');
  lines.push('- [Config key namespaces](#config-key-namespaces)');
  lines.push('- [Exit codes](#exit-codes)');
  lines.push('');
  lines.push('## Commands and flags');
  lines.push('');
  lines.push('Flags listed below are the contracted flags tracked in `public-surface.json` (operation parameters, curated CLI help records, and the skill-resolver surface); `—` means the command carries no contracted flags in the manifest (check `gbrain <command> --help`).');
  lines.push('');

  for (const letter of letters) {
    lines.push(`### ${letter}`);
    lines.push('');
    lines.push('| Command | Flags | Summary |');
    lines.push('| --- | --- | --- |');
    for (const cmd of byLetter.get(letter)!) {
      const bare = cmd.replace(/^gbrain\s+/, '');
      const flags = flagsByCommand.get(cmd) ?? [];
      const flagsCell = flags.length ? flags.map((f) => codeSpan(f)).join(', ') : '—';
      const info = metadata.get(bare);
      let summaryCell: string;
      if (info?.aliasOf) {
        summaryCell = escapeCell(`Alias for ${codeSpan(`gbrain ${info.aliasOf}`)}. ${info.summary}`);
      } else if (info?.summary) {
        summaryCell = escapeCell(info.summary);
      } else {
        summaryCell = `Run ${codeSpan(`${cmd} --help`)}.`;
      }
      lines.push(`| ${codeSpan(cmd)} | ${flagsCell} | ${summaryCell} |`);
    }
    lines.push('');
  }

  lines.push('## Contracted JSON fields');
  lines.push('');
  lines.push('| Command | Field |');
  lines.push('| --- | --- |');
  for (const entry of jsonFields) {
    const idx = entry.lastIndexOf(' .');
    if (idx >= 0) {
      lines.push(`| ${codeSpan(escapeCell(entry.slice(0, idx)))} | ${codeSpan(escapeCell(entry.slice(idx + 1)))} |`);
    } else {
      lines.push(`| ${codeSpan(escapeCell(entry))} | — |`);
    }
  }
  lines.push('');

  const byNamespace = new Map<string, number>();
  for (const key of configKeys) {
    const ns = key.includes('.') ? key.slice(0, key.indexOf('.')) : '(top-level)';
    byNamespace.set(ns, (byNamespace.get(ns) ?? 0) + 1);
  }
  const namespaces = [...byNamespace.entries()].sort(([a], [b]) => asciiCompare(a, b));

  lines.push('## Config key namespaces');
  lines.push('');
  lines.push(
    `All ${configKeys.length} contracted configuration keys grouped by namespace (read/write via ${codeSpan("gbrain config get <key>")} and ${codeSpan("gbrain config set <key> <value>")}; full list in [${codeSpan(MANIFEST)}](contracts/public-surface.json)).`,
  );
  lines.push('');
  lines.push('| Namespace | Keys |');
  lines.push('| --- | ---: |');
  for (const [ns, count] of namespaces) {
    const label = ns === '(top-level)' ? '(top-level)' : codeSpan(`${ns}.*`);
    lines.push(`| ${label} | ${count} |`);
  }
  lines.push('');

  const byExit = new Map<number, string[]>();
  for (const [code, num] of exitEntries) {
    const list = byExit.get(num) ?? [];
    list.push(code);
    byExit.set(num, list);
  }
  const exitNumbers = [...byExit.keys()].sort((a, b) => a - b);

  lines.push('## Exit codes');
  lines.push('');
  lines.push(
    `Summary of all ${exitEntries.length} registered error codes in [${codeSpan(MANIFEST)}](contracts/public-surface.json). See [error codes guide](guides/error-codes.md) and [error codes catalog](reference/error-codes-catalog.md) for per-code recovery guidance.`,
  );
  lines.push('');
  lines.push('| Exit code | Count | Registered codes |');
  lines.push('| ---: | ---: | --- |');
  for (const num of exitNumbers) {
    const codes = byExit.get(num)!;
    const preview = codes.length <= 6
      ? codes.map((c) => codeSpan(c)).join(', ')
      : `${codes.slice(0, 5).map((c) => codeSpan(c)).join(', ')}, +${codes.length - 5} more`;
    lines.push(`| ${num} | ${codes.length} | ${preview} |`);
  }
  lines.push('');

  return lines.join('\n');
}

export async function main(argv: string[], root = resolve(import.meta.dir, '..')): Promise<number> {
  const unknownArgs = argv.filter((arg) => arg !== '--check');
  if (unknownArgs.length > 0) {
    console.error('Usage: bun scripts/generate-cli-reference.ts [--check]');
    console.error(`Unknown argument(s): ${unknownArgs.join(' ')}`);
    return 2;
  }
  const surfacePath = join(root, MANIFEST);
  if (!existsSync(surfacePath)) {
    console.error(`FAIL: ${MANIFEST} not found at ${surfacePath}.`);
    console.error('Fix:  bun scripts/build-public-surface.ts (or bun run regen:all)');
    return 1;
  }
  const surface = JSON.parse(readFileSync(surfacePath, 'utf8')) as PublicSurface;
  const metadata = await loadCliMetadata(root);
  const rendered = renderCliReferenceMarkdown(surface, metadata);
  const outPath = join(root, CLI_REFERENCE_PATH);

  if (argv.includes('--check')) {
    if (existsSync(outPath) && readFileSync(outPath, 'utf8') === rendered) {
      console.log(`✓ ${CLI_REFERENCE_PATH} is fresh`);
      return 0;
    }
    console.error(`FAIL: ${CLI_REFERENCE_PATH} is stale or missing.`);
    console.error('Fix:  bun run build:cli-reference (or bun run regen:all), then commit it.');
    console.error(shownLine('bun run build:cli-reference'));
    return 1;
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, rendered, 'utf8');
  console.log(`Wrote ${outPath} (${rendered.length} bytes, ${rendered.split('\n').length} lines).`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
