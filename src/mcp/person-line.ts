/** The person line (core/access/person-line.ts) on the MCP side: the block a dispatched read carries, and the words the three places that answer `initialize` add to the server instructions. */
import type { BrainEngine } from '../core/engine.ts';
import type { AuthInfo } from '../core/ops/contract.ts';
import { STDIO_MAY_ACT_FOR_KEY } from '../core/access/audience.ts';
import { boundIdentity } from '../core/access/caller.ts';
import { boundMemberId } from '../core/access/member-sources.ts';
import { ownerMemberId } from '../core/access/owner.ts';
import { loadPersonLine, personLineInstruction, personLineTarget, renderPersonLine } from '../core/access/person-line.ts';
import { redactConnectionInfo } from '../core/audit/redact-connection-info.ts';
import { frameOverCap } from '../core/egress-budget.ts';
import { redactUrlsInText } from '../core/url-redact.ts';
import { isMissingSchemaObject } from '../core/utils.ts';
import type { DispatchOpts, ToolResult } from './dispatch.ts';
import type { InstructionContent } from './instructions.ts';

export interface LoadedPersonLine { about: string; asker: string | null; owner: string | null }
/** A database error can quote the connection string, so a warning goes out without it. */
const personLineWarning = (message: string): void => { process.stderr.write(`${redactConnectionInfo(redactUrlsInText(message))}\n`); };

/** The line this read carries, or null; never rejects, because a line that cannot be loaded leaves the read as it was. */
export async function personLineFor(engine: BrainEngine, opts: DispatchOpts, who: Omit<Parameters<typeof personLineTarget>[0], 'boundMember' | 'owner'>): Promise<LoadedPersonLine | null> {
  try {
    const boundMember = boundMemberId(await boundIdentity(engine, opts.auth, opts.transport, opts.transport === 'stdio' && !opts.auth ? opts.stdioMember : undefined));
    const owner = await ownerMemberId(engine);
    const target = personLineTarget({ ...who, boundMember, owner });
    const about = await loadPersonLine(engine, target, { auth: opts.auth, ...(opts.transport === 'stdio' && !opts.auth ? { stdioAbout: opts.stdioAbout } : {}) });
    return about === null ? null : { about, asker: target && 'person' in target ? target.person : null, owner };
  } catch (e) {
    if (isMissingSchemaObject(e, 'column', 'about')) return null; // a brain whose schema is behind this version has no line yet
    personLineWarning(`[person-line] the line about who this read is for could not be loaded, so the read goes out without it: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** Adds the person line as the text block right after the result, where a script that prints the start of a small answer still shows it; an error result, and one the block alone would push over the frame cap, stay as they are. */
export async function withPersonLine(engine: BrainEngine, result: ToolResult, loading: Promise<LoadedPersonLine | null> | null, pageIds: readonly number[], caller: Parameters<typeof frameOverCap>[1]): Promise<ToolResult> {
  const line = await loading;
  if (!line || result.isError) return result;
  const text = await renderPersonLine(engine, line.about, { ids: pageIds, result: result.content[0]?.text ?? '' }, line.asker, line.owner, personLineWarning);
  const carried = { ...result, content: [...result.content.slice(0, 1), { type: 'text' as const, text }, ...result.content.slice(1)] };
  if (!await frameOverCap(carried, caller)) return carried;
  personLineWarning('[person-line] the result fills this connection, so the line about who it is for was left out; ask for less in one call to get it.');
  return result;
}

/** `named`: this request already names whom it serves (an audience, a room or an actor). A lookup that fails adds nothing. */
export async function readPersonInstruction(engine: BrainEngine, caller: { transport: 'stdio' | 'http'; auth?: AuthInfo; stdioMember?: string; stdioAbout?: string; named?: boolean }): Promise<Pick<InstructionContent, 'person'>> {
  try {
    const { auth } = caller;
    const actsForOthers = !!caller.named || (auth ? !!auth.mayActFor?.length || !!auth.attest : !!(await engine.getConfig(STDIO_MAY_ACT_FOR_KEY))?.trim());
    const boundMember = boundMemberId(await boundIdentity(engine, auth, caller.transport, caller.stdioMember));
    const person = await personLineInstruction(engine, { boundMember, owner: await ownerMemberId(engine), sameReader: !actsForOthers, auth, ...(auth ? {} : { stdioAbout: caller.stdioAbout }) });
    return person ? { person } : {};
  } catch (e) {
    if (!isMissingSchemaObject(e, 'column', 'about')) personLineWarning(`[person-line] the server instructions go out without the line about who this connection answers: ${e instanceof Error ? e.message : String(e)}`);
    return {}; // silent-read-ok: the failure is on stderr, and a session starts without advice rather than not at all
  }
}
