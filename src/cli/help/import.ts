/** D3 curated help for `gbrain import` (flags read by src/commands/import.ts runImport). */
import type { CliHelpSpec } from '../command-table.ts';

export const help: CliHelpSpec = {
  summary: 'Import a directory (or one file) of markdown into the brain.',
  usage: 'gbrain import <dir|file> [--source <id> | --source-id <id>] [--no-embed] [--workers <n>] [--fresh] [--exclude <glob>]... [--include-gitignored] [--allow-noncanonical-root] [--convert-documents] [--slug <slug>] [--log-noop] [--calls [--prefix <slug prefix>]] [--json]',
  flags: [
    { name: '--source', type: 'string', desc: 'Write into this source id (must already exist; see `gbrain sources list`).' },
    { name: '--source-id', type: 'string', desc: 'Same as --source; pass one or the other.' },
    { name: '--no-embed', type: 'boolean', desc: 'Skip embeddings (no provider calls); embed the new pages later with `gbrain embed`.' },
    { name: '--workers', type: 'number', desc: 'Parallel import workers (positive integer, default 1; clamped to the connection budget).' },
    { name: '--fresh', type: 'boolean', desc: 'Ignore the resume checkpoint and walk every file again; where a file and its page both changed, take the file.' },
    { name: '--exclude', type: 'string', desc: 'Leave out files whose path below the folder matches this glob, for example `drafts/**` (repeatable; not with --calls).' },
    { name: '--include-gitignored', type: 'boolean', desc: 'Also import files git ignores.' },
    { name: '--allow-noncanonical-root', type: 'boolean', desc: 'Import even when the directory is not the source\'s configured root.' },
    { name: '--convert-documents', type: 'boolean', desc: 'When importing a directory, also convert .docx, .xlsx, .pptx, .csv, .tsv, and .svg files offline into distinct Markdown notes (single-file document imports convert automatically).' },
    { name: '--slug', type: 'string', desc: 'Target page slug for a single converted document file (overrides the derived <stem>-<ext> slug).' },
    { name: '--log-noop', type: 'boolean', desc: 'Write an ingest_log row even when nothing changed.' },
    { name: '--calls', type: 'boolean', desc: 'Import .txt and .md call or meeting transcripts once each as <prefix>/<date>-<title> pages, credentials redacted, keyword-only.' },
    { name: '--prefix', type: 'string', desc: 'With --calls: the slug folder for the call pages (default calls).' },
    { name: '--json', type: 'boolean', desc: 'Print the import summary as JSON on stdout (progress stays on stderr).' },
  ],
  examples: [
    'gbrain import ~/notes',
    'gbrain import ~/notes --source notes --no-embed',
    'gbrain import ./brain --workers 4 --json',
    'gbrain import ~/call-exports --calls --prefix company/calls --source company --no-embed',
  ],
};
