/** The person line in the initialize instructions, for the three places that answer `initialize` (instructions.ts, access/person-line.ts). */
import type { BrainEngine } from '../core/engine.ts';
import type { AuthInfo } from '../core/ops/contract.ts';
import { STDIO_MAY_ACT_FOR_KEY } from '../core/access/audience.ts';
import { boundIdentity } from '../core/access/caller.ts';
import { boundMemberId } from '../core/access/member-sources.ts';
import { ownerMemberId } from '../core/access/owner.ts';
import { personLineInstruction } from '../core/access/person-line.ts';
import type { InstructionContent } from './instructions.ts';

/** `named`: this request already names whom it serves (an audience, a room or an actor). A lookup that fails adds nothing. */
export async function readPersonInstruction(engine: BrainEngine, caller: { transport: 'stdio' | 'http'; auth?: AuthInfo; stdioMember?: string; stdioAbout?: string; named?: boolean }): Promise<Pick<InstructionContent, 'person'>> {
  try {
    const { auth } = caller;
    const actsForOthers = !!caller.named || (auth ? !!auth.mayActFor?.length || !!auth.attest : !!(await engine.getConfig(STDIO_MAY_ACT_FOR_KEY))?.trim());
    const boundMember = boundMemberId(await boundIdentity(engine, auth, caller.transport, caller.stdioMember));
    const person = await personLineInstruction(engine, { boundMember, owner: await ownerMemberId(engine), sameReader: !actsForOthers, auth, ...(auth ? {} : { stdioAbout: caller.stdioAbout }) });
    return person ? { person } : {};
  } catch { return {}; }
}
