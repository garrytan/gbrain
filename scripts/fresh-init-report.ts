#!/usr/bin/env bun
/** Report-only public fresh-init probe. Uses the C1 corpus and CLI/MCP argv, with explicit per-arm outcomes. */
import { resolve } from 'node:path';
import { runReport } from './fresh-init/runner.ts';
const out = resolve(process.argv[2] ?? '.context/fresh-init');
await runReport(out);
console.log(`Fresh-init report: ${out}/report.md`);
