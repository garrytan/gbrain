/**
 * `gbrain transcripts audit-secrets` — the read-only installed-base audit for
 * credentials in conversation pages imported before the transcript lane's
 * `labeled_credential` detector (logic in core/transcripts/secret-audit.ts).
 * Lists affected page slugs and hit counts per pattern, never a value; caches
 * the summary for the `transcript_secret_exposure` doctor check.
 */

import type { BrainEngine } from '../core/engine.ts';

export const TRANSCRIPTS_AUDIT_HELP = `Usage:
  gbrain transcripts audit-secrets [--source-id S] [--json]

Scans every imported conversation page (all sources, or one with
--source-id) with the transcript import's secret detectors and lists the
pages that still carry a credential: slug, source and hit count per
pattern, never the matched text. Pages imported before the
labeled-credential detector (password: …, login user / pass) are not
rewritten automatically; this finds them. Read-only: no page changes. The
summary is cached for \`gbrain doctor --only transcript_secret_exposure\`.

Next actions are separate and each is yours to choose:
  review   gbrain get <slug>
  redact   gbrain repair secret-spans --source <id> --slug <slug>   (preview first; replaces the credential with a marker)
  edit     gbrain put <slug> < edited.md   (remove the credential, keep the page)
  remove   gbrain delete <slug> --purge    (ask the user first; no recovery window)
First replace a real credential where it was issued (SECURITY.md, "If a
secret reached the brain"): it was stored in readable form, and no redaction,
edit or delete reaches git history, backups, synced copies or exports.

  --source-id S     Audit one source (default: every source)
  --json            Machine-readable result
`;

export async function runTranscriptsAuditSecrets(engine: BrainEngine, args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(TRANSCRIPTS_AUDIT_HELP);
    return;
  }
  let json = false;
  let sourceId: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') { json = true; continue; }
    if (a === '--source-id' && args[i + 1] && !args[i + 1]!.startsWith('-')) { sourceId = args[++i]; continue; }
    const { exitCliError, usageError } = await import('../cli/cli-error.ts');
    exitCliError(usageError(`gbrain transcripts audit-secrets does not accept ${a}; nothing was scanned.`,
      'Run `gbrain transcripts audit-secrets --json` (every source) or add `--source-id <id>`.'), 'transcripts', { json: args.includes('--json') });
  }
  const { auditTranscriptSecrets, saveTranscriptSecretAudit } = await import('../core/transcripts/secret-audit.ts');
  const { NAMED_SECRET_RULES } = await import('../core/secret-scan.ts');
  const { BROAD_SECRET_RULES } = await import('../core/secret-spans.ts');
  const result = await auditTranscriptSecrets(engine, { sourceId });
  const cached = await saveTranscriptSecretAudit(engine, result);
  const repairable = new Set([...NAMED_SECRET_RULES, ...BROAD_SECRET_RULES]);
  const found = Object.keys(result.by_pattern);
  const editOnly = found.filter((rule) => !repairable.has(rule));
  const editOnlyNote = editOnly.length ? ` The repair has no rule for ${editOnly.join(', ')} hits; edit those pages instead.` : '';
  const slug = [{ name: 'slug', how: 'One `slug` from `pages` above.' }];
  const nextActions = result.pages_affected === 0 ? [] : [
    { action: 'review', argv: ['gbrain', 'get', '<slug>'], inputs: slug, why: 'Read the page at the listed lines to confirm each hit is a real credential.' },
    ...(found.length > editOnly.length ? [{ action: 'redact', argv: ['gbrain', 'repair', 'secret-spans', '--source', '<source_id>', '--slug', '<slug>'],
      inputs: [{ name: 'source_id', how: 'The `source_id` of that page in `pages` above.' }, ...slug],
      why: `Preview replacing the credential with a marker in the live page, its chunks and facts, and its inline retained versions; the preview prints the apply command and what it leaves unchanged. Its default rules skip high_entropy_assignment and labeled_credential hits; name those rules to include them.${editOnlyNote}` }] : []),
    { action: 'edit', argv: ['gbrain', 'put', '<slug>'], inputs: slug, why: 'Rewrite the page with the credential removed (page content on stdin); the rest of the conversation stays searchable.' },
    { action: 'remove', next: 'ask_user', argv: ['gbrain', 'delete', '<slug>', '--purge'], inputs: slug, why: 'Purging a conversation page loses the whole session with no recovery window; ask the user before running it.' },
    { action: 'rotate', next: 'ask_user', why: 'A credential that reached a page may also sit in git history, synced copies or exports; ask the user to replace it where it was issued, which no redaction can do for them (SECURITY.md, "If a secret reached the brain").' },
  ];
  if (json) {
    console.log(JSON.stringify({ ...result, cached, next_actions: nextActions }, null, 2));
    return;
  }
  console.log(`transcript secret audit (${result.source_id ? `source: ${result.source_id}` : 'every source'}): ${result.pages_scanned} conversation page(s) scanned, ${result.pages_affected} carry ${result.hits_total} credential hit(s)`);
  for (const p of result.pages) {
    const counts = Object.entries(p.hits).map(([k, v]) => `${k}=${v}`).join(', ');
    console.log(`  ${p.source_id}:${p.slug}  ${counts}${p.lines.length ? `  (lines ${p.lines.join(', ')})` : ''}`);
  }
  if (result.pages_affected > 0) {
    console.log('Replace each real credential where it was issued first: it was stored in readable form, and redacting the page does not make it safe.');
    const redact = found.length > editOnly.length ? 'redact with `gbrain repair secret-spans --source <id> --slug <slug>`, ' : '';
    console.log('Next (separately): review with `gbrain get <slug>`, ' + redact + 'edit with `gbrain put <slug> < edited.md`, or remove with `gbrain delete <slug> --purge` after asking the user. Git history, backups and exports are not changed by any of these.' + editOnlyNote);
  }
  if (!cached) {
    console.error('[transcripts] the audit summary could not be cached; `gbrain doctor` will keep asking for an audit.');
  }
}
