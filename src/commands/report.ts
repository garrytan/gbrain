/**
 * gbrain report — Save a structured report to brain/reports/.
 *
 * Deterministic: zero LLM calls. Creates timestamped report pages
 * for audit trails of enrichment sweeps, maintenance runs, syncs, etc.
 *
 * Usage:
 *   gbrain report --type enrichment-sweep --title "Enrichment Sweep" --content "..."
 *   echo "report body" | gbrain report --type meeting-sync --title "Meeting Sync"
 *   gbrain report --type enrichment-sweep --dir /path/to/brain
 *   cat report.md | gbrain report --type maintenance --expect-bytes "$(wc -c < report.md)"
 */

import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { readStdinPayload } from '../core/stdin-read.ts';
import { exitCliError } from '../cli/cli-error.ts';
import { assertExpectedInput, inlineExpectationError, takeInputExpectation, type InputExpectation } from '../cli/input-check.ts';

const HELP = `Usage: gbrain report --type <name> --title "..." --content "..." [--dir <brain>]
  Or pipe content via stdin:
    echo "report body" | gbrain report --type meeting-sync --title "Daily Sync"

  --expect-bytes N     Write the report only if the text read from stdin is exactly N bytes
  --expect-sha256 HEX  Write the report only if the text read from stdin has this SHA-256

  A sender that dies partway closes the pipe like one that finished. Without one of
  those flags, report cannot tell and saves the part it got.

  Common types: enrichment-sweep, meeting-sync, maintenance, backlink-check, lint
  Creates: brain/reports/{type}/{YYYY-MM-DD-HHMM}.md`;

export async function runReport(argv: string[]) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(HELP); return; }
  let args: string[];
  let expect: InputExpectation | null;
  try { ({ expect, rest: args } = takeInputExpectation(argv)); } catch (error) { exitCliError(error, 'report'); }
  const typeIdx = args.indexOf('--type');
  const titleIdx = args.indexOf('--title');
  const contentIdx = args.indexOf('--content');
  const dirIdx = args.indexOf('--dir');

  const reportType = typeIdx >= 0 ? args[typeIdx + 1] : null;
  const brainDir = dirIdx >= 0 ? args[dirIdx + 1] : '.';

  // Validate reportType to prevent path traversal
  if (reportType && !/^[a-z0-9][a-z0-9-]*$/.test(reportType)) {
    console.error('Report type must be lowercase alphanumeric with hyphens only (e.g., "enrichment-sweep")');
    process.exit(1);
  }

  if (!reportType) {
    console.error(HELP);
    process.exit(1);
  }

  // Read content from --content arg or stdin
  let content = contentIdx >= 0 ? args[contentIdx + 1] : null;
  if (content && expect) exitCliError(inlineExpectationError('report'), 'report');
  if (!content && !process.stdin.isTTY) {
    // Async, bounded read: SIGTERM still works and an open-but-silent pipe times out (C5).
    const read = await readStdinPayload('echo "report body" | gbrain report --type <name>');
    if (!read.ok) {
      console.error(`gbrain report: ${read.message}`);
      process.exit(1);
    }
    try { assertExpectedInput(expect, read.raw, 'stdin'); } catch (error) { exitCliError(error, 'report'); }
    content = read.text;
  }

  if (!content?.trim()) {
    console.error('No content provided. Use --content "..." or pipe via stdin.');
    process.exit(1);
  }

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timeStr = `${pad(now.getHours())}${pad(now.getMinutes())}`;
  const timePretty = `${pad(now.getHours())}:${pad(now.getMinutes())}`;

  const title = titleIdx >= 0
    ? args[titleIdx + 1]
    : reportType.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

  const filename = `${dateStr}-${timeStr}.md`;
  const reportDir = join(brainDir, 'reports', reportType);
  mkdirSync(reportDir, { recursive: true });

  const page = `---
title: "${title} -- ${dateStr}"
type: note
report_type: ${reportType}
date: ${dateStr}
time: "${timePretty}"
---

# ${title} -- ${dateStr} ${timePretty}

${content.trim()}
`;

  const filepath = join(reportDir, filename);
  writeFileSync(filepath, page);
  console.log(filepath);
}
