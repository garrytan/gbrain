import { parseArgs } from 'node:util';
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { opError } from '../../core/ops/contract.ts';
import { acceptPreview, annotate, decisionStatus, inspectProposal, permitPrivate, previewPrivatePolicy, previewProposal, previewRestore, previewUpgrade, rebind,
  rejectProposal, stageUpgrade } from '../../core/gnosis/review.ts';
import { maxBytes } from '../../core/gnosis/records.ts';
import { provision } from '../../core/gnosis/provision.ts';
import { operatorStatus, recoveryPreview, resolveAttempt, sourcePreview } from '../../core/gnosis/recovery.ts';
import { diagnostic, outcome, recordTrace } from '../../core/gnosis/status.ts';
import { Hold, type Reply } from '../../core/gnosis/editor.ts';
import { OperationError } from '../../core/ops/contract.ts';

const usage = `Local reviewer only: gbrain gnosis VERB [ID] --source SOURCE --slug PAGE [--json]
  review                            List private work and charge status
  preview --source SOURCE           Count queued, blocked and zero-result work
  verify | explain                  Check bundle pins or explain readiness
  annotate --annotation JSON        Preview the current page's verified labels; confirm with --expect and --request-id
  rebind                            Stage a metadata correction with the confirmed annotation digest
  permit-private WORK               Preview new private IDs; confirm before mapping (no reader permission)
  revoke | disable                  Preview stopping one page or the source; confirm with --expect
  reconcile ATTEMPT                 Preview a known reply; confirm with --expect and --request-id
  retry ATTEMPT --allow-duplicate   Preview one possible duplicate charge
  abandon ATTEMPT                   Stop without releasing uncertain costs
  show WORK                         Inspect proposals and previous IDs
  show WORK --assign JSON           Preview candidate ID to prior ID or "new" assignments
  accept WORK | reject WORK         Require --expect DIGEST --request-id UUID
  status UUID --expect DIGEST       Reconcile an acceptance by its request ID
  restore GENERATION                Preview; confirm with --expect DIGEST --request-id UUID
  upgrade IDEA                      Preview a fixture-v2 rating; confirm the same way
Use --from-preview - instead of --expect to read a preview from stdin. A preview is never a decision.`;

function invalid(): never {
  throw opError('invalid_params', 'This local review command needs an exact target and arguments.', usage);
}

export async function localReview(engine: BrainEngine, args: string[], lookup?: (key: string) => Promise<Reply | null>) {
  if (!args.length || args.includes('--help')) { console.log(usage); return; }
  const text = { type: 'string' } as const;
  const { positionals, values, tokens } = parseArgs({ args, strict: true, allowPositionals: true, tokens: true,
    options: { source: text, slug: text, assign: text, annotation: text, expect: text, 'from-preview': text, 'request-id': text,
      'allow-duplicate': { type: 'boolean' }, json: { type: 'boolean' } } });
  const keys = tokens.flatMap(token => token.kind === 'option' ? [token.name] : []);
  const [verb, target] = positionals;
  const { source, slug, assign, annotation, 'request-id': request } = values;
  let expect = values.expect;
  if (values['from-preview'] !== undefined) {
    if (values['from-preview'] !== '-' || expect !== undefined || process.stdin.isTTY) invalid();
    const input = await new Promise<string>((resolve, reject) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (part: string) => {
        buf += part;
        if (Buffer.byteLength(buf) > 4 * maxBytes) {
          process.stdin.destroy();
          reject(opError('invalid_params', 'Preview input exceeds the size limit.', 'Pass a bounded JSON preview from gbrain gnosis.'));
        }
      });
      process.stdin.on('end', () => resolve(buf));
      process.stdin.on('error', reject);
    });
    try { expect = JSON.parse(input).expect; } catch { invalid(); }
    if (typeof expect !== 'string') invalid();
  }
  if (!source || positionals.length !== (['review', 'preview', 'explain', 'verify', 'annotate', 'rebind', 'revoke', 'disable'].includes(verb) ? 1 : 2) ||
      new Set(keys).size !== keys.length) invalid();
  if ((verb === 'retry') !== !!values['allow-duplicate']) invalid();
  if ((verb === 'annotate') !== (annotation !== undefined)) invalid();
  if (assign !== undefined && verb !== 'show') invalid();
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  if (request !== undefined && !uuid.test(request) || target && verb !== 'restore' && !uuid.test(target)) invalid();
  if (expect !== undefined && !/^[0-9a-f]{64}$/.test(expect)) invalid();
  if (verb === 'revoke' || verb === 'disable') {
    if (request || (verb === 'revoke') !== !!slug) invalid();
    return provision(engine, source, slug ? { action: 'revoke', slug } : { action: 'disable' }, expect);
  }
  if (verb === 'status' ? !expect || request !== undefined : !!expect !== !!request) invalid();
  if (expect && !['status', 'restore', 'upgrade', 'accept', 'reject', 'reconcile', 'abandon', 'retry', 'annotate', 'rebind', 'permit-private'].includes(verb)) invalid();
  if (!slug) {
    if (!['preview','review','explain'].includes(verb)) invalid();
    return sourcePreview(engine, source);
  }
  const scope = { source, slug };
  const execute = async () => {
    switch (verb) {
      case 'annotate': {
        if (!annotation || Buffer.byteLength(annotation) > maxBytes) invalid();
        let labels;
        try { labels = JSON.parse(annotation); } catch { invalid(); }
        try { return await annotate(engine, scope, labels, expect && request ? { expect, requestId: request } : undefined); }
        catch (error) {
          if (error instanceof Error && /^(invalid_(role|span|record|speaker|citation)|stale_attestation|ambiguous_turn)$/.test(error.message)) {
            throw new Hold('invalid_labels');
          }
          throw error;
        }
      }
      case 'rebind':
        if (!expect || !request) invalid();
        return { id: await rebind(engine, scope, expect, request), status: 'proposed' };
      case 'permit-private':
        if (!expect || !request) return previewPrivatePolicy(engine, scope, target);
        return { id: await permitPrivate(engine, scope, target, expect, request), status: 'private_only' };
      case 'review': return operatorStatus(engine, scope);
      case 'preview': return sourcePreview(engine, source);
      case 'explain': return (await operatorStatus(engine, scope)).readiness;
      case 'verify': {
        const { bundle, readiness } = await operatorStatus(engine, scope);
        return { ...bundle, effects: 'none', ...(bundle.compatible ? {} : { problem: readiness.recovery,
          review: ['gbrain', 'gnosis', 'review', '--source', source, '--slug', slug, '--json'] }) };
      }
      case 'reconcile':
      case 'abandon':
      case 'retry': {
        const choice = verb === 'retry' ? 'allow_one_duplicate' : verb;
        if (!lookup && choice !== 'abandon') {
          const status = await operatorStatus(engine, scope);
          if (!status.jobs.some(job => job.attempts?.some(a => a.reference === target && a.state === 'unknown'))) throw new Hold('stale_attempt');
          throw new Hold('send_unknown');
        }
        const provider = lookup ?? (async () => null);
        if (!expect || !request) return recoveryPreview(engine, scope, target, provider, choice);
        const id = await resolveAttempt(engine, scope, target, provider, choice, expect, request);
        return { id, status: choice === 'abandon' ? 'abandoned' : 'pending',
          effects: choice === 'abandon' ? 'reservation_retained' : choice === 'allow_one_duplicate' ? 'one_duplicate_authorized' : 'reply_recovered',
          ceiling: choice === 'allow_one_duplicate' ? 1 : 0, verify: ['gbrain', 'gnosis', 'review', '--source', source, '--slug', slug, '--json'] };
      }
      case 'status': return decisionStatus(engine, scope, target, expect!);
      case 'show': {
        if (assign === undefined) return inspectProposal(engine, scope, target);
        let map;
        try { map = JSON.parse(assign); } catch { invalid(); }
        if (!map || Array.isArray(map) || typeof map !== 'object' || Object.values(map).some(id => typeof id !== 'string')) invalid();
        return previewProposal(engine, scope, target, map);
      }
      case 'accept':
        if (!expect || !request) invalid();
        return acceptPreview(engine, scope, { work: target }, expect, request);
      case 'reject':
        if (!expect || !request) invalid();
        return { id: await rejectProposal(engine, scope, target, expect, request), status: 'rejected' };
      case 'upgrade':
        return expect && request ? { id: await stageUpgrade(engine, scope, target, expect, request), status: 'pending' }
          : previewUpgrade(engine, scope, target);
      case 'restore':
        if (!/^[1-9]\d*$/.test(target) || !Number.isSafeInteger(Number(target))) invalid();
        return expect && request ? acceptPreview(engine, scope, { restore: Number(target) }, expect, request)
          : previewRestore(engine, scope, Number(target));
      default: invalid();
    }
  };
  return execute();
}

export async function run(engine: BrainEngine, args: string[]) {
  try {
    const result = await localReview(engine, args);
    if (result && 'compatible' in result && !result.compatible) {
      const problem = outcome('schema_mismatch');
      const message = result.matchesBuild
        ? 'The installed bundle matches this build. The processing grant does not. Review the grant before renewing it; nothing was sent.'
        : 'The installed bundle differs from the build pins. Upgrade the installation and verify it again; nothing was sent.';
      const verify = ['gbrain','gnosis',...args];
      const fix = result.matchesBuild ? { next: 'run', argv: result.review, verify: { argv: verify } }
        : { next: 'tell_user_to_run', command: 'gbrain upgrade', verify: { argv: verify } };
      process.stderr.write(`${message}\n`);
      if (args.includes('--json')) console.log(JSON.stringify({ contract_version: 1, ...result, ...problem, message, fix }));
      process.stderr.write(`Verify: ${verify.join(' ')}\n`);
      setCliExitVerdict(1);
      return;
    }
    if (result !== undefined) console.log(JSON.stringify(result));
  } catch (error) {
    const cause = error instanceof OperationError ? error.code : error instanceof Hold ? error.message :
      (error as { code?: string })?.code?.startsWith('ERR_PARSE_ARGS') ? 'invalid_params' : 'unexpected';
    const problem = outcome(cause);
    const reference = crypto.randomUUID();
    const trace = problem.reason === 'unexpected' ? recordTrace(cause, reference) : undefined;
    const scope = { source: args[args.indexOf('--source') + 1], slug: args[args.indexOf('--slug') + 1] };
    const recovery = args.includes('--source') && args.includes('--slug') && /^[a-z0-9_.-]+$/.test(scope.source) &&
      /^[a-z0-9_./-]+$/.test(scope.slug) && cause !== 'permission_denied'
      ? diagnostic(cause, scope, /^[a-f0-9-]{36}$/.test(args[1]) ? args[1] : undefined)
      : { effects: 'unknown', fix: { next: 'run', argv: ['gbrain', 'gnosis', '--help'], verify: { argv: ['gbrain', 'status'] } } };
    const message = `${problem.why} Check status before repeating a mutation.`;
    process.stderr.write(`${message}\n`);
    if (args.includes('--json')) console.log(JSON.stringify({ contract_version: 1, ...problem, message, ...recovery,
      ...(trace ? { reference, trace } : {}) }));
    process.stderr.write(`Verify: ${recovery.fix.verify.argv.join(' ')}\n`);
    setCliExitVerdict(1);
    return;
  }
}
