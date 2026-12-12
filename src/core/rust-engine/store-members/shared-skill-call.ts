/**
 * The store call every shared-skill member runs through (part8-87.ts, part56-carried-87.ts): a store refusal leaves as
 * the Postgres error the SQL engines throw, so a caller that tells a unique violation (23505), a foreign key or
 * delivery-lease refusal (23503) or a malformed uuid (22P02) apart reads the same code on every engine. Not a member
 * file: it exports no BrainEngine member.
 */
import { storeErrorCode } from '../store-errors.ts';
import { storeCall } from './common.ts';

const PG_CODE: ReadonlyArray<[RegExp, string]> = [[/_(pkey|key)$/, '23505'], [/_fkey$/, '23503'], [/^shared_skill_delivery_lease$/, '23503']];

/** A store refusal as the Postgres error the SQL engines throw; any other error unchanged. */
function asPostgresError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const code = storeErrorCode(error);
  if (code === 'invalid_argument' && /invalid input syntax for type uuid/.test(error.message)) {
    return Object.assign(new Error(error.message), { code: '22P02' });
  }
  if (code !== 'constraint_violation') return error;
  const constraint = /\(constraint ([a-z0-9_]+)\)$/.exec(error.message)?.[1];
  const pgCode = constraint ? PG_CODE.find(([re]) => re.test(constraint))?.[1] : undefined;
  if (!constraint || !pgCode) return error;
  return Object.assign(new Error(error.message.replace(/ \(constraint [a-z0-9_]+\)$/, '')), { code: pgCode, constraint_name: constraint });
}

export async function sharedSkillCall<T>(member: string, run: () => Promise<T>): Promise<T> {
  try {
    return await storeCall({ member }, run);
  } catch (error) {
    throw asPostgresError(error);
  }
}
