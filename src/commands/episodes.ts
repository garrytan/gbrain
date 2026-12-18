import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { BrainEngine } from '../core/engine.ts';
import { setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { episodeError } from '../core/episodes/errors.ts';
import { writeCliError } from '../cli/cli-error.ts';
import { boundedFile, loadFixture, parseObject } from '../core/episodes/portable.ts';
import { defaultTerms, digest, failure, parsePolicy, requireValid, scopeOf, timestamp, token } from '../core/episodes/validate.ts';
import { isVoiceRef } from '../core/voice-ref/identity.ts';
import { enableEpisodes, episodeStatus, fixtureRows, importFixture, normalizeRows, purgeEpisodes, queryEpisodes, requireOwner, stopEpisodes } from '../core/episodes/service.ts';
import { historicalSlice, loadEnrolledPolicy, previewEpisodes, syncEpisodes } from '../core/episodes/sync.ts';
import { episodeTransaction } from '../core/engine-sql/episodes.ts';
import type { EpisodeQuery } from '../core/episodes/types.ts';
export { EPISODE_SUBCOMMANDS as SUBCOMMANDS } from '../cli/subcommands.ts';

export function printUsage(): void {
  console.log(HELP);
}

const HELP = `Usage: gbrain episodes <command> --source ID --project ID [--json]
Off by default. Read cited execution evidence, not conversations or usage.
  preview|enable --policy FILE     inspect or enroll selected inputs on this host
  status [--epoch ID] [--receipt ID]  check collection and searchable counts
  sync                             process one bounded input slice
  disable|revoke                   pause collection or also close reads
  import --manifest FILE --available-through UTC --dry-run|--apply [--resume ID]
  import --policy FILE --from UTC --until UTC --dry-run|--apply [--resume ID]
  report --input ID --junit FILE --job FILE   append mapped test evidence only
  query --view timeline|tree|search|event|recurrence [--run ID] [--event ID]
        [--since UTC] [--until UTC] [--tool NAME] [--skill ID] [--revision ID]
        [--outcome STATUS] [--experiment ID] [--domain NAME] [--subject NAME]
        [--voice-ref REF] [--term QUERY] [--format compact|full] [--eligibility all|eligible]
        [--cursor ID] [--limit N]
  export                           one scoped page of permitted evidence
  purge --preview|--confirm TOKEN  remove the whole partition only after approval
Use episode_query on a scoped MCP connection. See docs/guides/engineering-episodes.md.
`;

const strings = ['source', 'project', 'policy', 'epoch', 'receipt', 'manifest', 'from', 'available-through', 'resume', 'input', 'junit', 'job',
  'view', 'run', 'event', 'since', 'until', 'tool', 'skill', 'revision', 'outcome', 'experiment', 'domain', 'subject', 'voice-ref', 'term', 'format', 'eligibility', 'cursor', 'limit', 'confirm'];
const flags = ['json', 'dry-run', 'apply', 'preview'];
const options = Object.fromEntries([...strings.map(k => [k, { type: 'string' as const }]), ...flags.map(k => [k, { type: 'boolean' as const }])]);

async function perform(engine: BrainEngine, cmd: string, args: string[]): Promise<Record<string, unknown>> {
  let v: Record<string, unknown>;
  try {
    const { values, tokens } = parseArgs({ args, options, tokens: true, allowPositionals: false });
    const names = tokens.flatMap(t => t.kind === 'option' ? [t.name] : []);
    requireValid(new Set(names).size === names.length);
    v = values;
  } catch { throw failure('episodes_invalid'); }
  await requireOwner(engine);
  if (cmd === 'status' && Object.keys(v).every(k => k === 'json')) {
    return episodeTransaction(engine, async store => ({ enrollments: await store.list() }));
  }
  const source_id = v.source, project = v.project;
  requireValid(token(source_id) && token(project));
  const scope = { source_id, project };
  const allowed = (...keys: string[]) => requireValid(Object.keys(v).every(k => ['source', 'project', 'json', ...keys].includes(k)));
  const attr = (name: string) => {
    const value = v[name];
    requireValid(typeof value === 'string' && value.length > 0);
    return value;
  };
  switch (cmd) {
    case 'preview':
    case 'enable': {
      allowed('policy');
      const policy = parsePolicy(parseObject(await boundedFile(attr('policy'), 131072)));
      requireValid(policy.source_id === source_id && policy.project === project);
      return cmd === 'preview' ? previewEpisodes(policy) : enableEpisodes(engine, policy);
    }
    case 'status':
      allowed('epoch', 'receipt');
      return episodeStatus(engine, scope, v.epoch as string | undefined, v.receipt as string | undefined);
    case 'sync':
      allowed();
      return syncEpisodes(engine, source_id, project);
    case 'revoke':
    case 'disable':
      allowed();
      return stopEpisodes(engine, scope, cmd === 'revoke' ? 'revoked' : 'disabled');
    case 'import': {
      requireValid(args.includes('--dry-run') !== Boolean(v.apply) && (!v.resume || v.apply));
      if (v.policy) {
        allowed('policy', 'from', 'until', 'resume', 'dry-run', 'apply');
        const p = parsePolicy(parseObject(await boundedFile(attr('policy'), 131072)));
        requireValid(p.source_id === source_id && p.project === project);
        return historicalSlice(engine, p, attr('from'), attr('until'), !!v.apply, v.resume as string | undefined);
      }
      allowed('manifest', 'available-through', 'resume', 'dry-run', 'apply');
      const fixture = await loadFixture(attr('manifest'), source_id, project, attr('available-through'));
      if (v.apply) return importFixture(engine, fixture, v.resume as string | undefined);
      const rows = fixtureRows(fixture, 0);
      return { count: rows.length, redacted: rows.filter(row => row.redacted).length, more: fixture.events.length > rows.length, effects: 'none' };
    }
    case 'report': {
      allowed('input', 'junit', 'job');
      const { p: policy } = await loadEnrolledPolicy(engine, source_id, project);
      const input = policy.inputs.find(i => i.origin === 'junit' && i.id === attr('input'));
      requireValid(input?.path && policy.source_id === source_id && policy.project === project);
      const { buildEpisodeReport } = await import('../core/episodes/report.ts');
      const job = parseObject(await boundedFile(attr('job'), 65536));
      const events = await buildEpisodeReport(await boundedFile(attr('junit')), job, scopeOf(policy), [...defaultTerms, ...policy.dictionary]);
      const gaps: Record<string, number> = {};
      const rows = normalizeRows({ input, scope: scopeOf(policy), dictionary: policy.dictionary, cursor: {}, maxBytes: 1048576,
        maxEvents: 100, since: '', until: '', deadline: 0, live: false }, events, new Date().toISOString(), gaps);
      requireValid(!Object.keys(gaps).length && rows.length > 0 && !rows.some(row => row.redacted));
      const text = rows.map(({ origin, input_id, verifier, producer, principal, first_available_at, redacted, ...row }) => JSON.stringify(row)).join('\n') + '\n';
      requireValid(Buffer.byteLength(text) <= 1048576);
      const file = await open(input.path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        requireValid((await file.stat()).isFile());
        await file.writeFile(text);
        await file.sync();
      } finally { await file.close(); }
      return { emitted: rows.length, digest: digest(text), searchable: false };
    }
    case 'export': {
      allowed('view', 'run', 'event', 'since', 'until', 'tool', 'skill', 'revision', 'outcome', 'experiment', 'domain', 'subject', 'voice-ref', 'term', 'format', 'eligibility', 'cursor', 'limit');
      const { source, json, limit, 'voice-ref': voiceRef, ...fields } = v;
      if (voiceRef !== undefined) requireValid(isVoiceRef(voiceRef));
      const q = { ...fields, ...scope, ...(voiceRef !== undefined ? { voice_ref: voiceRef as string } : {}), view: v.view ?? 'timeline', limit: Number(limit ?? 8) } as EpisodeQuery;
      requireValid(['timeline', 'tree', 'search', 'event', 'recurrence'].includes(q.view));
      requireValid([q.since, q.until].every(t => !t || timestamp(t)));
      return queryEpisodes(engine, q);
    }
    case 'purge':
      allowed('preview', 'confirm');
      if (Boolean(v.preview) === Boolean(v.confirm) || v.confirm === 'preview') throw failure('episodes_confirmation');
      return purgeEpisodes(engine, scope, v.preview ? 'preview' : attr('confirm'));
    default: throw failure('episodes_invalid');
  }
}

export async function runEpisodes(engine: BrainEngine, args: string[]) {
  if (!args.length || args.includes('--help') || args.includes('-h')) return writeStdoutFinal(HELP);
  const json = args.includes('--json');
  try {
    const result = await perform(engine, args[0], args.slice(1));
    const partial = result.more && args[0] === 'import' && args.includes('--apply');
    const failed = result.code && result.code !== 'ok' && result.code !== 'not_due';
    if (partial || failed) {
      const code = partial ? 'episodes_partial' : result.code;
      const extra = { ...result, code, degraded: true, ...(partial ? {
        resume: ['--resume', result.receipt], effects: 'partial',
      } : {}) };
      setCliExitVerdict(writeCliError(episodeError({ code }), 'episodes', { json, extra }));
      return;
    }
    await writeStdoutFinal(JSON.stringify({ contract_version: 1, ...result }, null, json ? undefined : 2) + '\n');
  } catch (err) {
    setCliExitVerdict(writeCliError(episodeError(err), 'episodes', { json }));
  }
}
