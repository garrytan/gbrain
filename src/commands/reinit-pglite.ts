import { withUnmanagedPglite } from '../core/persistence/maintenance.ts';
import { assertManagedFilesystemWrite } from '../core/persistence/filesystem-guard.ts';
/**
 * `gbrain reinit-pglite` — start over when a PGLite brain can no longer be read.
 *
 * A brain that can be read is left alone: `gbrain migrate embeddings --to
 * <model> --dim <N>` changes the model or width in place and keeps every page,
 * fact and rule. One that cannot is moved aside to `<path>.bak`, never deleted,
 * and an empty brain takes its place. Nothing is imported (#13323): purges,
 * exclude rules and access rules are lost with the old brain, so the command
 * lists the folders it could find, says what may come back, names the next
 * steps and exits 1.
 *
 * Destructive. Consent via requireConsent (A4): a TTY prompt, or
 * `--yes --expect <plan_hash>` (bound to this brain and target); non-TTY
 * without it exits 3 with the consent payload. `--json` for scripts.
 */

import { existsSync, readFileSync, statSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { loadConfig, loadConfigFileOnly, configPath, gbrainPath } from '../core/config.ts';
import { computePlanHash, type PlanSelection } from '../core/consent.ts';
import { shellQuote } from '../core/shell-quote.ts';
import { consentGateOrExit } from '../core/consent-cli.ts';
import { findBackups, readOldBrain } from './reinit-sources.ts';

interface ReinitOpts {
  embeddingModel: string;
  embeddingDimensions: number;
  yes: boolean;
  jsonOutput: boolean;
  customPath: string | null;
}

export async function runReinitPglite(args: string[]): Promise<void> {
  const opts = parseArgs(args);

  // Confirm we're on PGLite. Refusing on Postgres because the SQL recipe
  // works there and migrating data is non-destructive — wipe-and-reinit
  // on Postgres would drop the entire brain.
  const cfg = loadConfig();
  if (cfg?.engine !== 'pglite') {
    fail(
      opts.jsonOutput,
      'not_pglite',
      `gbrain reinit-pglite is for PGLite brains only (current engine: ${cfg?.engine || 'none'}). ` +
        `For Postgres, see docs/embedding-migrations.md for the in-place ALTER recipe.`,
    );
  }

  // Resolve the active brain path. `--path` override > config > default.
  const dbPath = opts.customPath
    || cfg.database_path
    || gbrainPath('brain.pglite');

  assertManagedFilesystemWrite(dbPath);

  if (!existsSync(dbPath)) {
    fail(
      opts.jsonOutput,
      'no_brain',
      `No PGLite brain found at ${dbPath}. Run \`gbrain init --pglite\` to create one.`,
    );
  }

  // Size for the user's awareness.
  let sizeMb = 0;
  try {
    const stats = statSync(dbPath);
    sizeMb = Math.round((stats.size / (1024 * 1024)) * 10) / 10;
  } catch { /* best-effort */ }

  const bakPath = dbPath + '.bak';
  // Show plan.
  if (!opts.jsonOutput) {
    console.log('');
    console.log('gbrain reinit-pglite — replace a PGLite brain that can no longer be read with an empty one.');
    console.log('');
    console.log('  Active brain:        ' + dbPath + (sizeMb > 0 ? ` (${sizeMb} MB)` : ''));
    console.log('  Backup destination:  ' + bakPath);
    console.log('  New embedding model: ' + opts.embeddingModel);
    console.log('  New dimensions:      ' + opts.embeddingDimensions);
    console.log('');
  }

  // Refuse before asking: the user's last rollback target is more valuable than this attempt's.
  if (existsSync(bakPath)) {
    fail(
      opts.jsonOutput,
      'bak_exists',
      `Backup already exists at ${bakPath}. Move or delete it first to avoid clobbering your previous rollback target.`,
    );
  }
  const { resolveSchemaEmbeddingDim } = await import('../core/embedding-dim-check.ts');
  const target = resolveSchemaEmbeddingDim({ embedding_model: opts.embeddingModel, embedding_dimensions: opts.embeddingDimensions });
  if (!target.ok) fail(opts.jsonOutput, 'invalid_embedding_target', `${target.error} Nothing was changed.`);

  // Read before asking: a brain that can still be read is never replaced, so nobody is asked to approve that.
  const old = await withUnmanagedPglite(dbPath, held => readOldBrain(dbPath, held)).catch((e: unknown) => fail(opts.jsonOutput, 'check_failed',
    `Could not check the brain at ${dbPath}: ${e instanceof Error ? e.message : String(e)}. Nothing was changed.`));
  if (!old.damage) {
    const migrate = `gbrain migrate embeddings --to ${shellQuote(opts.embeddingModel)} --dim ${opts.embeddingDimensions}`;
    fail(opts.jsonOutput, 'brain_readable', `Nothing was changed: this brain can still be read, and starting over would lose what is only in it. `
      + `To change the embedding model or width and keep everything, run ${migrate} --dry-run to see the cost, then ${migrate} --yes --max-cost-usd <amount>. `
      + `If the brain misbehaves, run gbrain doctor, then gbrain pglite-repair --dry-run. `
      + `To start over anyway, move ${shellQuote(dbPath)} aside yourself and run gbrain init --pglite.`, { next: [`${migrate} --dry-run`] });
  }

  const backups = findBackups(dbPath);
  const restoreFirst = backups.length
    ? `You have a gbrain backup from ${backups[0]!.date}. Restoring it keeps everything up to that day: ${restoreCommand(backups[0]!.path)}. `
    : 'If you have an archive from gbrain backup create, restore that instead: gbrain backup restore <archive> --into <new folder>. ';
  const configFile = configPath();
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- dbPath is the operator's own brain folder and the file name is minted here
  const configCopy = existsSync(configFile) ? join(dbPath, `.gbrain-config-${Date.now()}`) : null;
  const [db, aside, bak, conf] = [dbPath, `${dbPath}.new-${Date.now()}`, bakPath, configFile].map(shellQuote);
  const rollback = `[ -e ${bak} ] && { [ ! -e ${db} ] || mv ${db} ${aside}; } && mv ${bak} ${db}${configCopy ? ` && mv ${shellQuote(configCopy)} ${conf}` : ''}`;

  // Consent (A4): destructive, bound to the plan (this brain path and the new
  // model/width): the approved command is `--yes --expect <plan_hash>`, so a
  // bare `--yes` retry re-asks instead of wiping.
  // Non-TTY without --yes refuses with exit 3 and the consent payload; --json
  // never implies consent; EOF/timeout at the TTY prompt is a decline.
  const reinitArgv = ['gbrain', 'reinit-pglite', '--embedding-model', opts.embeddingModel,
    '--embedding-dimensions', String(opts.embeddingDimensions),
    ...(opts.customPath ? ['--path', opts.customPath] : [])];
  const selection: PlanSelection = { brain: dbPath, source: null, operation: 'reinit-pglite', records: [{ id: dbPath }],
    parameters: { embedding_model: opts.embeddingModel, embedding_dimensions: opts.embeddingDimensions },
    effects: ['destructive'] };
  await consentGateOrExit({
    command: 'reinit-pglite', effects: ['destructive'], actor: 'agent',
    what: `Replace the PGLite brain at ${dbPath} with an empty one`,
    why: `The brain cannot be read: ${old.damage}.`,
    risk: `The new brain is empty: pages, remembered facts, members, access rules and settings are NOT carried over. They stay only in the old one, which is moved to ${bakPath} and not deleted. To put it back: ${rollback}. `
      + `${restoreFirst}If you have not tried it yet, run gbrain pglite-repair --dry-run first: it can repair some damage in place. `
      + `Your note folders are not touched; you add them again yourself.`,
    user_message: `Your brain at ${dbPath} can no longer be read (${old.damage}). `
      + (backups.length ? `You have a backup from ${backups[0]!.date} (${backups[0]!.path}); restoring it is the better way back. ` : 'Do you have a backup you would rather restore? ')
      + `Otherwise I can move the damaged brain to ${bakPath} and start an empty one, and you add your note folders again. Start over?`,
    argv: reinitArgv,
    plan_hash: computePlanHash(selection),
    selection,
    args: opts.yes ? [...args, '--yes'] : args,
  }, { json: opts.jsonOutput });

  // Step 1: the brain moves aside (the .bak collision was refused above) with a copy of the config file its width
  // belongs to. The copy can hold provider keys: it is private to its owner, and its name has no ending any import reads.
  await withUnmanagedPglite(dbPath, async held => {
    if (configCopy) writeFileSync(configCopy, readFileSync(configFile), { mode: 0o600, flag: 'wx' });
    try { held.moveTo(bakPath); } catch (e: unknown) { if (configCopy) rmSync(configCopy, { force: true }); throw e; }
  }).catch((e: unknown) => fail(opts.jsonOutput, 'backup_failed',
    `Failed to move the brain to ${bakPath}: ${e instanceof Error ? e.message : String(e)}. Nothing was changed.`));

  // WAL-repair state travels with the OLD brain (red-team: a fresh brain at
  // the same path must not inherit the old brain's open repair episode,
  // cooldown, or reap quarantine — a stale episodeBackupPath would be reused
  // over the NEW brain's WAL).
  for (const sibling of [`${dbPath}.wal-repair-attempt.json`, `${dbPath}.lock-reap.json`, `${dbPath}.repair-failed.json`]) {
    try { rmSync(sibling, { force: true }); } catch { /* best-effort */ }
  }

  if (!opts.jsonOutput) console.log(`Moved the old brain to ${bakPath}`);

  // Step 2: an empty brain at the new model/dimensions through runInit (the full Lane B precedence chain + dim-mismatch
  // detector + saveConfig merge). `--db-only` keeps init from binding the default source to a new empty folder; a
  // GBRAIN_SOURCE naming a source the new brain does not have yet would refuse the init. Under --json stdout carries one
  // document, this command's own, so init runs without --json and its lines go to stderr.
  const stdout = { log: console.log, write: process.stdout.write };
  if (opts.jsonOutput) {
    console.log = console.error;
    process.stdout.write = ((chunk: string | Uint8Array) => process.stderr.write(chunk)) as typeof process.stdout.write;
  }
  const releaseStdout = () => { console.log = stdout.log; process.stdout.write = stdout.write; };
  /** init ends the process on its own refusals; the old brain is already moved by then, so say where it is. */
  const onExit = (code: number) => { releaseStdout(); report(`gbrain stopped while it created the new brain (exit ${code})`); };
  let stopped: string | null = null;
  process.once('exit', onExit);
  const ambientSource = process.env.GBRAIN_SOURCE;
  process.env.GBRAIN_SOURCE = 'default';
  try {
    const { runInit } = await import('./init.ts');
    await runInit(['--pglite', '--db-only', '--path', dbPath, '--embedding-model', opts.embeddingModel, '--embedding-dimensions', String(opts.embeddingDimensions),
      ...(opts.jsonOutput ? ['--non-interactive'] : [])]);
  } catch (e: unknown) {
    stopped = e instanceof Error ? e.message : String(e);
  } finally {
    if (ambientSource === undefined) delete process.env.GBRAIN_SOURCE; else process.env.GBRAIN_SOURCE = ambientSource;
    process.removeListener('exit', onExit);
    releaseStdout();
  }
  report(stopped);
  process.exit(1);

  /** The one result of the command: always an error, because the user's notes are not back yet. */
  function report(stop: string | null): void {
    const add = (id: string, path: string) => id === 'default' ? `gbrain sources set-path default ${path}` : `gbrain sources add ${shellQuote(id)} --path ${path}`;
    const ready = old.folders.filter(f => !f.warning);
    const next = stop !== null ? [rollback]
      : [...(ready.length ? ready.map(f => add(f.source_id, shellQuote(f.path))) : [add('default', '<your main notes folder>'), add('<id>', '<folder>')]), 'gbrain sync --all'];
    const message = stop !== null
      ? `The new brain was not created: ${stop}. Your old brain is at ${bakPath}. Put it back with the rollback command.`
      : `The new brain is empty. The old one could not be read (${old.damage}); it is at ${bakPath}, unchanged. Your notes are not imported yet.`;
    const warning = 'Before you import: the new brain does not know what you purged, withdrew or kept out. '
      + 'Pages you purged come back if their files are still in a folder, and files your old rules left out (sync.exclude, write_gate.external_mode) are read. '
      + 'Members, access rules and private marks that were only in the database are gone too. Remove such files and set those rules again first. '
      + 'Never add a folder that has a brain, a backup of one or your gbrain config inside it: the first sync commits every file of a folder that has no Git commit yet.';
    if (opts.jsonOutput) {
      console.log(JSON.stringify({
        status: 'error',
        reason: stop !== null ? 'rebuild_stopped' : 'old_brain_unreadable',
        message,
        ...(backups.length ? { restore_first: restoreCommand(backups[0]!.path), backups } : {}),
        warning,
        folders_found: old.folders,
        next,
        brain_path: dbPath,
        backup_path: bakPath,
        rollback,
        embedding_model: opts.embeddingModel,
        embedding_dimensions: opts.embeddingDimensions,
        synced: false,
      }));
      return;
    }
    console.log('');
    console.error(message);
    if (stop === null) {
      if (backups.length) console.error(`\nYou have a gbrain backup from ${backups[0]!.date}. Restoring it is the better way back:\n  ${restoreCommand(backups[0]!.path)}`);
      console.error(`\n${warning}`);
      console.error(old.folders.length ? '\nFolders the old brain still named (there may have been more):' : '\nThe old brain could not say which folders it had.');
      for (const f of old.folders) console.error(`  ${f.source_id}: ${f.path}${f.warning ? ` (not in the steps below: ${f.warning})` : ''}`);
      console.error(`\nThen:\n${next.map(c => `  ${c}`).join('\n')}`);
    }
    console.log(`\nTo put the old brain back:\n  ${rollback}`);
  }
}

const restoreCommand = (archive: string) => `gbrain backup restore ${shellQuote(archive)} --into <new folder>`;

function parseArgs(args: string[]): ReinitOpts {
  const helpRequested = args.includes('--help') || args.includes('-h');
  if (helpRequested) {
    printHelp();
    process.exit(0);
  }

  const yes = args.includes('--yes') || args.includes('-y');
  const jsonOutput = args.includes('--json');

  const modelIdx = args.indexOf('--embedding-model');
  const dimsIdx = args.indexOf('--embedding-dimensions');
  const pathIdx = args.indexOf('--path');

  // Default omitted flags from the config FILE. Deliberately
  // `loadConfigFileOnly()`, NOT `loadConfig()`: loadConfig merges the
  // GBRAIN_EMBEDDING_MODEL / GBRAIN_EMBEDDING_DIMENSIONS env overrides,
  // and a transient outage-shell export must not silently change the
  // rebuild target. Precedence: explicit flag > config-file value >
  // hard-fail (the original missing_model/missing_dims errors).
  const fileCfg = (modelIdx < 0 || dimsIdx < 0) ? loadConfigFileOnly() : null;

  let embeddingModel: string;
  if (modelIdx >= 0) {
    if (modelIdx === args.length - 1) {
      fail(jsonOutput, 'missing_model', '--embedding-model <provider:model> is required.');
    }
    embeddingModel = args[modelIdx + 1];
  } else if (fileCfg?.embedding_model) {
    embeddingModel = fileCfg.embedding_model;
    console.error(`--embedding-model defaulted from config: ${embeddingModel}`);
  } else {
    fail(
      jsonOutput,
      'missing_model',
      '--embedding-model <provider:model> is required (no embedding_model in the config file to default from).',
    );
  }

  let dimsStr: string;
  let dimsFromConfig = false;
  if (dimsIdx >= 0) {
    if (dimsIdx === args.length - 1) {
      fail(jsonOutput, 'missing_dims', '--embedding-dimensions <N> is required.');
    }
    dimsStr = args[dimsIdx + 1];
  } else if (fileCfg?.embedding_dimensions !== undefined && fileCfg?.embedding_dimensions !== null) {
    dimsStr = String(fileCfg.embedding_dimensions);
    dimsFromConfig = true;
  } else {
    fail(
      jsonOutput,
      'missing_dims',
      '--embedding-dimensions <N> is required (no embedding_dimensions in the config file to default from).',
    );
  }

  const dims = parseInt(dimsStr, 10);
  if (!Number.isInteger(dims) || dims <= 0) {
    fail(jsonOutput, 'invalid_dims', `--embedding-dimensions must be a positive integer (got: ${dimsStr}).`);
  }
  if (dimsFromConfig) {
    console.error(`--embedding-dimensions defaulted from config: ${dims}`);
  }

  return {
    embeddingModel,
    embeddingDimensions: dims,
    yes,
    jsonOutput,
    customPath: pathIdx >= 0 && pathIdx < args.length - 1 ? args[pathIdx + 1] : null,
  };
}

function printHelp(): void {
  console.log(`Usage: gbrain reinit-pglite [options]

Start over with an empty brain when the PGLite brain can no longer be read. A brain
that can be read is left alone: use gbrain migrate embeddings to change the embedding
model or width and keep every page, fact and rule.

Embedding target (each defaults from the config file when omitted):
  --embedding-model <provider:model>   New embedding model (e.g. openai:text-embedding-3-large).
                                       Defaults to embedding_model in ~/.gbrain/config.json.
  --embedding-dimensions <N>           New dimension count (e.g. 1280, 1536, 2048).
                                       Defaults to embedding_dimensions in ~/.gbrain/config.json.

Defaults read the config FILE only; GBRAIN_EMBEDDING_MODEL /
GBRAIN_EMBEDDING_DIMENSIONS env overrides are deliberately ignored so a
transient shell export cannot change the rebuild target. If neither the
flag nor the config file provides a value, the command fails.

Optional:
  --path <path>                        Active brain path (default: ~/.gbrain/brain.pglite).
  --yes --expect <plan_hash>           Authorize the wipe without a prompt, only after the user
                                       approved it (the refusal prints the exact command).
  --no-sync                            Accepted and ignored: nothing is imported.
  --json                               Emit structured JSON output on stdout.

Examples:
  # Use the model/dimensions already in the config file (prints the plan and
  # asks; non-interactive callers get the approved command):
  gbrain reinit-pglite

  # Name them yourself:
  gbrain reinit-pglite --embedding-model voyage:voyage-4 --embedding-dimensions 1024

The old brain is moved to \`<path>.bak\`, never deleted; the command prints how to put it
back. Nothing is imported: it lists the note folders it could still find, says what may
come back when you add them (pages you purged, files your rules kept out), prints the
next steps and exits 1. Restore an archive from gbrain backup create first if you have one.

See also:
  gbrain doctor                        Diagnose dim mismatches before/after.
  gbrain pglite-repair --dry-run       Repair torn WAL in place, data preserved.
  gbrain backup restore --help         Go back to an archive you made earlier.
  docs/embedding-migrations.md         Full background + Postgres recipe.
`);
}

function fail(jsonOutput: boolean, reason: string, message: string, more: Record<string, unknown> = {}): never {
  if (jsonOutput) {
    console.log(JSON.stringify({ status: 'error', reason, message, ...more }));
  } else {
    console.error(message);
  }
  process.exit(1);
}
