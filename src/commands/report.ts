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
 */

import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { readStdinPayload } from '../core/stdin-read.ts';

export async function runReport(args: string[]) {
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
    console.error('Usage: gbrain report --type <name> --title "..." --content "..." [--dir <brain>]');
    console.error('  Or pipe content via stdin:');
    console.error('    echo "report body" | gbrain report --type meeting-sync --title "Daily Sync"');
    console.error('');
    console.error('  Common types: enrichment-sweep, meeting-sync, maintenance, backlink-check, lint');
    console.error('  Creates: brain/reports/{type}/{YYYY-MM-DD-HHMM}.md (a second one in the same minute ends in -2)');
    process.exit(1);
  }

  // Read content from --content arg or stdin
  let content = contentIdx >= 0 ? args[contentIdx + 1] : null;
  if (!content && !process.stdin.isTTY) {
    // Async, bounded read: SIGTERM still works and an open-but-silent pipe times out (C5).
    const read = await readStdinPayload('echo "report body" | gbrain report --type <name>');
    if (!read.ok) {
      console.error(`gbrain report: ${read.message}`);
      process.exit(1);
    }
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

  // Two reports of one type can share a minute: the later one takes the next free name, never the earlier one's (#13378).
  const base = join(reportDir, `${dateStr}-${timeStr}`);
  let filepath = `${base}.md`;
  for (let n = 2; !createFile(filepath, page); n++) filepath = `${base}-${n}.md`;
  console.log(filepath);
}

/** Writes a new file. False when the name is taken. */
function createFile(filepath: string, content: string): boolean {
  try {
    writeFileSync(filepath, content, { flag: 'wx' });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  }
}
