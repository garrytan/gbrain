import { withUnmanagedPglite } from '../core/persistence/maintenance.ts';
import { assertManagedFilesystemWrite } from '../core/persistence/filesystem-guard.ts';
/**
 * `gbrain reinit-pglite` — wipe-and-reinit PGLite brain in one command.
 *
 * Last-resort width change on PGLite (PGLite cannot `ALTER COLUMN TYPE
 * vector(N)` — pgvector ships as WASM): moves the datastore aside to
 * `<path>.bak`, re-inits at the new width, registers the old brain's note
 * folders again and imports them (reinit-sources.ts).
 * DB-only pages and `remember` facts are NOT carried over (they live only in
 * the moved-aside datastore). Turning embeddings on for a keyless brain never
 * needs this: readiness's `embeddingEnablement` enables in place and keeps
 * everything; a width change with preserved data is
 * `gbrain migrate embeddings --to <model> --dim <N>`.
 *
 * Destructive. Consent via requireConsent (A4): a TTY prompt, or
 * `--yes --expect <plan_hash>` (bound to this brain and target); non-TTY
 * without it exits 3 with the consent payload. `--json` for scripts.
 */

import { copyFileSync, existsSync, statSync, rmSync } from 'fs';
import { loadConfig, loadConfigFileOnly, configPath, gbrainPath } from '../core/config.ts';
import { computePlanHash, type PlanSelection } from '../core/consent.ts';
import { shellQuote } from '../core/shell-quote.ts';
import { consentGateOrExit } from '../core/consent-cli.ts';
import { importFolder, mustDeferEmbeds, readOldBrain, restoreFolders, type FolderReport } from './reinit-sources.ts';

interface ReinitOpts {
  embeddingModel: string;
  embeddingDimensions: number;
  yes: boolean;
  jsonOutput: boolean;
  customPath: string | null;
  noSync: boolean;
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

  // Show plan.
  if (!opts.jsonOutput) {
    console.log('');
    console.log('gbrain reinit-pglite — wipe and re-create the PGLite brain.');
    console.log('');
    console.log('  Active brain:        ' + dbPath + (sizeMb > 0 ? ` (${sizeMb} MB)` : ''));
    console.log('  Backup destination:  ' + dbPath + '.bak');
    console.log('  New embedding model: ' + opts.embeddingModel);
    console.log('  New dimensions:      ' + opts.embeddingDimensions);
    console.log('  Re-sync after init:  ' + (opts.noSync ? 'NO (--no-sync)' : 'YES'));
    console.log('');
    console.log('This is destructive: every page, chunk, and embedding in the');
    console.log('brain is wiped, then the note folders it knew are imported again.');
    console.log('The .bak folder keeps the old brain; the rollback command is printed at the end.');
    console.log('');
  }

  // Consent (A4): destructive, bound to the plan (this brain path and the new
  // model/width): the approved command is `--yes --expect <plan_hash>`, so a
  // bare `--yes` retry re-asks instead of wiping.
  // Non-TTY without --yes refuses with exit 3 and the consent payload; --json
  // never implies consent; EOF/timeout at the TTY prompt is a decline.
  const bakPath = dbPath + '.bak';
  const configFile = configPath(), configBak = `${bakPath}.config.json`;
  const [db, aside, bak, conf, confBak] = [dbPath, `${dbPath}.new-${Date.now()}`, bakPath, configFile, configBak].map(shellQuote);
  const rollback = `[ ! -e ${db} ] || mv ${db} ${aside}; mv ${bak} ${db} && mv ${confBak} ${conf}`;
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
  const reinitArgv = ['gbrain', 'reinit-pglite', '--embedding-model', opts.embeddingModel,
    '--embedding-dimensions', String(opts.embeddingDimensions),
    ...(opts.customPath ? ['--path', opts.customPath] : []), ...(opts.noSync ? ['--no-sync'] : [])];
  const selection: PlanSelection = { brain: dbPath, source: null, operation: 'reinit-pglite', records: [{ id: dbPath }],
    parameters: { embedding_model: opts.embeddingModel, embedding_dimensions: opts.embeddingDimensions, sync: !opts.noSync },
    effects: ['destructive'] };
  await consentGateOrExit({
    command: 'reinit-pglite', effects: ['destructive'], actor: 'agent',
    what: `Wipe and re-create the PGLite brain at ${dbPath}`,
    why: `PGLite cannot change the vector width in place, so the brain is moved aside and re-initialized at ${opts.embeddingDimensions} dimensions for ${opts.embeddingModel}.`,
    risk: `Every page, chunk and embedding is removed from the active brain; DB-only pages and remember facts are NOT carried over `
      + `(they stay only in the backup). The brain is first moved to ${bakPath}; restore with: ${rollback}. `
      + `The note folders it knew are imported again; if it cannot be read, you add them again by hand. `
      + `To keep everything instead, use gbrain migrate embeddings --to <model> --dim <N>.`,
    user_message: `Wipe and re-create your brain (${sizeMb > 0 ? `${sizeMb} MB, ` : ''}${dbPath}) for ${opts.embeddingModel}? `
      + `DB-only pages and remembered facts are not carried over; a backup is kept at ${bakPath}.`,
    argv: reinitArgv,
    plan_hash: computePlanHash(selection),
    selection,
    args: opts.yes ? [...args, '--yes'] : args,
  }, { json: opts.jsonOutput });

  // Step 1 (#13323): the list of note folders lives only in the brain about to be moved, so it is read first, from a
  // private copy. An unreadable brain registers nothing later: a guessed folder would import the wrong files.
  // Step 2: the brain moves aside (the .bak collision was refused above) with the config file its width belongs to.
  // One hold of the datastore lock covers both, so nothing is added to the brain after it was read.
  const old = await withUnmanagedPglite(dbPath, async held => {
    const brain = await readOldBrain(dbPath, held);
    if (brain.readable && brain.access.length) return brain;
    copyFileSync(configFile, configBak);
    try { held.moveTo(bakPath); } catch (e: unknown) { rmSync(configBak, { force: true }); throw e; }
    return brain;
  }).catch((e: unknown) => fail(opts.jsonOutput, 'backup_failed',
    `Failed to back up brain to ${bakPath}: ${e instanceof Error ? e.message : String(e)}. Nothing was changed.`));
  if (old.readable && old.access.length) {
    fail(opts.jsonOutput, 'access_rules_present', `Nothing was changed. This brain decides who may read what (${old.access.join(', ')}), and a rebuild would lose that and could make private notes readable. `
      + `To change the embedding model and keep everything, run gbrain migrate embeddings --to ${opts.embeddingModel} --dim ${opts.embeddingDimensions}. `
      + `If the brain is damaged, run gbrain pglite-repair first; to start over anyway, move ${dbPath} aside, run gbrain init --pglite --db-only, and set the members and rules again before you add a folder.`);
  }
  const folders = old.readable ? old.folders : [], leftOut = old.readable ? old.left_out : [];

  // WAL-repair state travels with the OLD brain (red-team: a fresh brain at
  // the same path must not inherit the old brain's open repair episode,
  // cooldown, or reap quarantine — a stale episodeBackupPath would be reused
  // over the NEW brain's WAL).
  for (const sibling of [`${dbPath}.wal-repair-attempt.json`, `${dbPath}.lock-reap.json`, `${dbPath}.repair-failed.json`]) {
    try { rmSync(sibling, { force: true }); } catch { /* best-effort */ }
  }

  if (!opts.jsonOutput) console.log(`Backed up brain to ${bakPath}`);

  let reports: FolderReport[] = folders.map(f => ({ source_id: f.id, path: f.path, status: 'not_synced', next: `gbrain sync --source ${f.id}` }));
  let restored = false, embeddingsPending = false, stopped: string | null = null;
  // Under --json stdout carries one document, this command's own: a success line from init must not precede a failure.
  const stdout = { log: console.log, write: process.stdout.write };
  if (opts.jsonOutput) {
    console.log = console.error;
    process.stdout.write = ((chunk: string | Uint8Array) => process.stderr.write(chunk)) as typeof process.stdout.write;
  }
  const releaseStdout = () => { console.log = stdout.log; process.stdout.write = stdout.write; };
  /** init ends the process on its own refusals; the brain is already moved by then, so say where it is. */
  const onExit = (code: number) => { releaseStdout(); report(`gbrain stopped while it created the new brain (exit ${code})`); };
  process.once('exit', onExit);
  try {
    // Step 3: re-init with the new model/dimensions through runInit (the full Lane B precedence chain + dim-mismatch
    // detector + saveConfig merge). `--db-only` keeps init from binding the default source to a new empty folder; a
    // GBRAIN_SOURCE naming a source the new brain does not have yet would refuse the init.
    const { runInit } = await import('./init.ts');
    const ambientSource = process.env.GBRAIN_SOURCE;
    process.env.GBRAIN_SOURCE = 'default';
    try {
      await runInit(['--pglite', '--db-only', '--path', dbPath, '--embedding-model', opts.embeddingModel, '--embedding-dimensions', String(opts.embeddingDimensions),
        ...(opts.jsonOutput ? ['--json', '--non-interactive'] : [])]);
    } finally {
      if (ambientSource === undefined) delete process.env.GBRAIN_SOURCE; else process.env.GBRAIN_SOURCE = ambientSource;
    }

    // Step 4: register the folders again and import each one (`--no-sync` registers only).
    if (old.readable) {
      const { createEngine } = await import('../core/engine-factory.ts');
      const engine = await createEngine({ engine: 'pglite' });
      try {
        await engine.connect({ database_path: dbPath, engine: 'pglite' });
        await restoreFolders(engine, old);
        restored = true;
        if (!opts.noSync) {
          const deferEmbeds = await mustDeferEmbeds(engine, folders, opts.jsonOutput);
          reports = [];
          for (const folder of folders) {
            console.log(`Importing ${folder.id} from ${folder.path}...`);
            reports.push(await importFolder(engine, folder, deferEmbeds));
          }
          embeddingsPending = await engine.countStaleChunks().then(n => n > 0, () => true);
        }
      } finally {
        try { await engine.disconnect(); } catch { /* best-effort */ }
      }
    }
  } catch (e: unknown) {
    stopped = e instanceof Error ? e.message : String(e);
  } finally {
    process.removeListener('exit', onExit);
    releaseStdout();
  }
  if (report(stopped)) process.exit(1);

  /** The one result of the command; true when it is an error. */
  function report(stop: string | null): boolean {
    const failed = reports.filter(r => r.status === 'failed');
    const missing = leftOut.filter(s => s.reason !== 'archived');
    const lost = 'Settings such as sync.exclude, access rules and the record of purged pages were not carried over, so set your rules again before you sync.';
    const problem = stop !== null && !restored
      ? { reason: 'rebuild_stopped', message: `The rebuild did not finish: ${stop}. Your old brain is safe at ${bakPath}. Go back to it with the rollback command, or finish by hand. ${lost}`, next: [rollback] }
      : !old.readable
        ? { reason: 'old_brain_unreadable', message: `The new brain is empty. The old one could not be read (${old.error}), so gbrain cannot tell which note folders it had. Add each one yourself. ${lost}`,
          next: ['gbrain sources set-path default <your main notes folder>', 'gbrain sources add <id> --path <folder>', 'gbrain sync --all'] }
        : stop !== null
          ? { reason: 'sync_incomplete', message: `The import stopped: ${stop}.`, next: ['gbrain sync --all'] }
          : failed.length || missing.length
            ? { reason: 'sync_incomplete', message: `The new brain is missing what the old one had: ${failed.length} folder(s) did not import whole and ${missing.length} source(s) were not added again.`,
              next: failed.flatMap(r => r.next ? [r.next] : []) }
            : null;
    const synced = !opts.noSync && !problem && folders.length > 0;

    if (opts.jsonOutput) {
      console.log(JSON.stringify({
        status: problem ? 'error' : 'success',
        ...(problem ? { reason: problem.reason, message: problem.message, next: problem.next } : {}),
        brain_path: dbPath,
        backup_path: bakPath,
        rollback,
        embedding_model: opts.embeddingModel,
        embedding_dimensions: opts.embeddingDimensions,
        synced,
        sources: reports,
        not_added: leftOut,
        ...(embeddingsPending ? { embeddings_pending: true, embed_command: 'gbrain embed --stale' } : {}),
      }));
      return problem !== null;
    }
    console.log('');
    for (const r of reports) console.log(`  ${r.source_id} (${r.path}): ${r.status === 'synced' ? `imported, ${r.added ?? 0} page(s) added` : r.status === 'failed' ? `not imported whole: ${r.error}` : restored ? 'registered, not imported' : 'not registered'}`);
    for (const s of leftOut) console.log(`  ${s.source_id}: not added again. ${s.message}`);
    if (!problem && !folders.length) console.log('  The old brain had no note folders, so nothing was imported.');
    if (embeddingsPending) console.log('  Some pages have no embeddings yet. Run: gbrain embed --stale');
    if (problem) console.error(`\n${problem.message}${problem.next.length ? `\nNext:\n${problem.next.map(c => `  ${c}`).join('\n')}` : ''}`);
    else if (opts.noSync && folders.length) console.log('\nNothing was imported (--no-sync). Run: gbrain sync --all');
    console.log(`\n${problem ? 'The new brain is incomplete.' : 'Reinit complete.'} To go back to the old brain:`);
    console.log(`  ${rollback}`);
    return problem !== null;
  }
}

function parseArgs(args: string[]): ReinitOpts {
  const helpRequested = args.includes('--help') || args.includes('-h');
  if (helpRequested) {
    printHelp();
    process.exit(0);
  }

  const yes = args.includes('--yes') || args.includes('-y');
  const jsonOutput = args.includes('--json');
  const noSync = args.includes('--no-sync');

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
    noSync,
  };
}

function printHelp(): void {
  console.log(`Usage: gbrain reinit-pglite [options]

Wipe the PGLite brain and re-init with new embedding model/dimensions.
This is the canonical path for switching embedding providers on PGLite
because pgvector (WASM) cannot ALTER vector column types in place.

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
  --no-sync                            Register the old brain's folders but import nothing.
  --json                               Emit structured JSON output on stdout.

Examples:
  # Switch from OpenAI/1536 to Voyage/1024:
  gbrain reinit-pglite --embedding-model voyage:voyage-4 --embedding-dimensions 1024

  # Skip the sync step (do it later):
  gbrain reinit-pglite --embedding-model openai:text-embedding-3-large \\
    --embedding-dimensions 1536 --no-sync

  # Rebuild with the model/dimensions already in the config file (prints
  # the plan and asks; non-interactive callers get the approved command):
  gbrain reinit-pglite

The note folders the old brain knew are registered again and imported; connector
sources are listed instead of added. A brain with members or access rules is refused
before anything is moved, because a rebuild would lose them. If a folder is not imported
whole, a source is not added again, or the old brain cannot be read, the command says
what to run next and exits 1.

The old brain is preserved as \`<path>.bak\`; the command prints how to go back to it.

See also:
  gbrain doctor                        Diagnose dim mismatches before/after.
  docs/embedding-migrations.md         Full background + Postgres recipe.
`);
}

function fail(jsonOutput: boolean, reason: string, message: string): never {
  if (jsonOutput) {
    console.log(JSON.stringify({ status: 'error', reason, message }));
  } else {
    console.error(message);
  }
  process.exit(1);
}
