/**
 * #13254: `gbrain recall` while a running `gbrain serve` holds a local brain. The serve's single-writer lock keeps this
 * CLI from opening the brain, so every recall form sends its brain reads to that serve as the `recall_read`
 * administration extension: the verified local CLI registration only, never an MCP session. Private facts, source
 * scope and stderr notes are therefore the ones the owner's own CLI reads with no serve running. Parsing, "today",
 * rendering, exit codes and --since-last-run cursor files stay in the CLI: they belong to the caller's shell.
 */
import type { BrainEngine, FactRow } from '../core/engine.ts';
import type { GBrainConfig } from '../core/config.ts';
import type { Notice } from '../core/agent-output.ts';
import type { OutputChunk } from '../core/cli-socket/protocol.ts';
import type { EntityCandidate } from '../core/facts/question-recall.ts';
import type { ParsedFlags, RecallRouting, RecallRows, RecallRowsQuery, RecallVerbResult } from './recall.ts';

type RecallScope = { sourceId: string; sourceIds: string[]; pinned: boolean };
type Read = 'verb' | 'scope' | 'rows';

/** The running serve that answers this recall's brain reads. */
export interface RecallOwner {
  verb(flags: ParsedFlags): Promise<RecallVerbResult>;
  scope(): Promise<RecallScope>;
  rows(query: RecallRowsQuery): Promise<RecallRows>;
}

interface RecallReadReply { value: unknown; output: OutputChunk[]; notices: Notice[]; source: string | null }

const FACT_DATES = ['valid_from', 'valid_until', 'expired_at', 'consolidated_at', 'embedded_at', 'created_at'] as const;
const iso = (date: Date | null) => date?.toISOString() ?? null;

/**
 * Runs `gbrain recall` through the serve that holds the selected brain. False leaves the command to the normal
 * engine path: no holder, or another short-lived command that will release the lock.
 */
export async function maybeRecallThroughOwner(hostConfig: GBrainConfig | null, args: string[]): Promise<boolean> {
  const { helpFlagRequested } = await import('../cli/subcommands.ts');
  const { isThinClient } = await import('../core/config.ts');
  if (helpFlagRequested(args) || isThinClient(hostConfig)) return false;
  const { resolveBrainId } = await import('../core/brain-resolver.ts');
  const { getCliOptions } = await import('../core/cli-options.ts');
  const { loadMounts } = await import('../core/brain-registry.ts');
  const { localAdministrationOwner, persistenceConfigForBrain, readEnvRefusal } = await import('../core/persistence/local-client.ts');
  const cli = getCliOptions();
  const brainId = resolveBrainId(cli.brain, process.cwd());
  const config = persistenceConfigForBrain(hostConfig, brainId, brainId === 'host' ? [] : loadMounts());
  if (!config) return false;

  const recall = await import('./recall.ts');
  const flags = recall.parseFlags(args);
  const { reportPersistenceCliError } = await import('./persistence-delegate.ts');
  try {
    const { opError } = await import('../core/ops/contract.ts');
    const resident = await localAdministrationOwner('recall_read', config, { read: { unsupported: holder => opError('owner_unavailable',
      `The running gbrain serve${holder.pid ? ` (PID ${holder.pid})` : ''} holds this brain and predates recall through a running server.`,
      'Call the recall tool on the connected gbrain MCP server, which works now. To use gbrain recall here, reopen the agent session (or restart the shared server) once so it runs this gbrain release.',
      { reason: 'live_serve', retryable: false, docs: 'docs/ENGINES.md#pglite-live-serve' }) } });
    if (!resident) return false;

    const { behaviorEnv, behaviorEnvDifferences } = await import('../core/cli-socket/identity.ts');
    const env = behaviorEnv(process.env);
    const differences = (providers: boolean) => resident.readEnv ? behaviorEnvDifferences(resident.readEnv, env, { providers }) : [];
    // A list form runs no search and calls no model: of these settings only the schema pack, which decides an entity's sibling pages, can change it.
    const refused = flags.question !== null || flags.query ? differences(true) : differences(false).filter(d => d.name === 'GBRAIN_SCHEMA_PACK');
    if (refused.length > 0) throw readEnvRefusal('recall', resident.holder, refused);

    const { PersistenceIpcTransportError } = await import('../core/persistence/ipc.ts');
    const { writeCliNotices } = await import('../core/interop-notices.ts');
    const { noteResolvedSource } = await import('../core/fix-routing.ts');
    const routing = { cwd: process.cwd(), env: process.env.GBRAIN_SOURCE ?? null };
    const clock = { since: iso(flags.since), today_date: iso(recall.recallTodayDate(flags, flags.since)) };
    const ask = async (read: Read, query?: Record<string, unknown>): Promise<unknown> => {
      let reply: RecallReadReply;
      try { reply = await resident.call({ read, args, routing, clock, ...(query ? { query } : {}) }, cli.timeoutMs ?? undefined) as RecallReadReply; }
      catch (error) {
        if (!(error instanceof PersistenceIpcTransportError)) throw error;
        throw opError('owner_unavailable', 'The running gbrain serve did not answer this recall, so no facts were read.',
          'Run the same command again: recall changes nothing in the brain. If it keeps failing, gbrain doctor --json shows which process holds the brain.', { retryable: true });
      }
      if (reply.source) noteResolvedSource(reply.source);
      for (const [stream, text] of reply.output) (stream === 'stdout' ? process.stdout : process.stderr).write(text);
      if (reply.notices.length > 0) writeCliNotices(reply.notices);
      return reply.value;
    };
    const owner: RecallOwner = {
      verb: async () => await ask('verb') as RecallVerbResult,
      scope: async () => await ask('scope') as RecallScope,
      rows: async query => {
        const answer = await ask('rows', { ...query, since: iso(query.since), todayDate: iso(query.todayDate),
          cursor: query.cursor && { ...query.cursor, since: iso(query.cursor.since) }, providersDiffer: differences(true).length > 0 }) as RecallRows;
        return { ...answer, rows: answer.rows.map(reviveFact) };
      },
    };
    await recall.runRecall(null as never, args, { timeoutMs: cli.timeoutMs ?? undefined, owner });
  } catch (error) {
    if (!await reportPersistenceCliError(error, flags.json)) throw error;
  }
  return true;
}

function reviveFact(row: FactRow): FactRow {
  const out = { ...row } as Record<string, unknown>;
  for (const name of FACT_DATES) if (typeof out[name] === 'string') out[name] = new Date(out[name] as string);
  return out as unknown as FactRow;
}

/** The serve's half: one read, with what it printed captured for the caller's stderr instead of the serve's log. */
export async function answerRecallRead(engine: BrainEngine, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { read, args, routing, flags, query } = await recallReadRequest(params);
  const { installOutputCapture, OutputCapture, withOutputCapture } = await import('../core/cli-socket/output-capture.ts');
  const { takeChatFallbackHopNotices } = await import('../core/ai/fallback-hop-queue.ts');
  const { SourceTargetError } = await import('../core/source-resolver.ts');
  installOutputCapture();
  const capture = new OutputCapture();
  return withOutputCapture(capture, async () => {
    let value: unknown;
    try { value = await runRecallRead(engine, read, args, routing, flags, query); }
    catch (error) {
      if (!(error instanceof SourceTargetError)) throw error;
      throw (await import('./recall.ts')).recallSourceError(error, (await import('../core/operations.ts')).verbError);
    }
    return { value, output: capture.chunks, notices: takeChatFallbackHopNotices(), source: capture.resolvedSource ?? null };
  });
}

async function runRecallRead(engine: BrainEngine, read: Read, args: string[], routing: RecallRouting, flags: ParsedFlags, query: RecallRowsQuery | null): Promise<unknown> {
  const recall = await import('./recall.ts');
  if (read === 'verb') return recall.recallVerbForCaller(engine, args, routing, flags);
  if (read === 'scope') {
    if (flags.watchSeconds !== null) {
      const { recordLookupTelemetry, RECALL_TELEMETRY_MODE } = await import('../core/search/telemetry.ts');
      recordLookupTelemetry(engine, RECALL_TELEMETRY_MODE);
    }
    return (await import('./recall-local-federated.ts')).resolveRecallSourceScope(engine, flags.source, false, flags.sourceExplicit, routing);
  }
  const answer = await recall.readRecallRows(engine, flags, query!, routing);
  return { ...answer, rows: answer.rows.map(row => ({ ...row, embedding: null })) } satisfies { ambiguous: EntityCandidate[] | null; rows: FactRow[] };
}

/** The request as this serve will run it; the caller is this brain's own CLI, so a malformed one is a version or client fault. */
async function recallReadRequest(params: Record<string, unknown>): Promise<{ read: Read; args: string[]; routing: RecallRouting; flags: ParsedFlags; query: RecallRowsQuery | null }> {
  const { opError } = await import('../core/ops/contract.ts');
  const malformed = () => opError('invalid_params', 'Malformed local recall request.',
    'This CLI and the running gbrain serve are probably different releases: reopen the agent session (or restart the shared server) once so both run the same gbrain.');
  const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(item => typeof item === 'string');
  const date = (v: unknown): Date | null => {
    if (v === null || v === undefined) return null;
    const at = typeof v === 'string' ? new Date(v) : null;
    if (!at || !Number.isFinite(at.getTime())) throw malformed();
    return at;
  };
  const { read, args, routing, clock, query } = params;
  if ((read !== 'verb' && read !== 'scope' && read !== 'rows') || !strings(args) || !record(clock) || !record(routing)
    || typeof routing.cwd !== 'string' || (routing.env !== null && typeof routing.env !== 'string')) throw malformed();
  const { parseFlags } = await import('./recall.ts');
  const flags: ParsedFlags = { ...parseFlags(args), since: date(clock.since), todayDate: date(clock.today_date) };
  const caller: RecallRouting = { cwd: routing.cwd, env: routing.env ?? undefined };
  if (read !== 'rows') return { read, args, routing: caller, flags, query: null };
  if (!record(query) || typeof query.sourceId !== 'string' || !strings(query.sourceIds) || query.sourceIds.length === 0
    || (query.variant !== 'briefing' && query.variant !== 'watch') || (query.cursor !== null && !record(query.cursor))) throw malformed();
  let cursor: RecallRowsQuery['cursor'] = null;
  if (query.cursor) {
    const since = date(query.cursor.since);
    const after = query.cursor.resumeAfter;
    if (!since || (after !== null && !(record(after) && typeof after.createdAt === 'string' && date(after.createdAt) && Number.isSafeInteger(after.id)))) throw malformed();
    cursor = { since, resumeAfter: after as { createdAt: string; id: number } | null };
  }
  return { read, args, routing: caller, flags, query: { sourceId: query.sourceId, sourceIds: query.sourceIds, cursor, since: date(query.since), todayDate: date(query.todayDate),
    variant: query.variant, providersDiffer: query.providersDiffer === true } };
}
