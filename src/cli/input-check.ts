/**
 * Whole-input checks for the commands that save text from stdin or a file
 * (`put`, `capture`, `append`, `report`).
 *
 * A pipe closes the same way when its sender finishes and when its sender
 * dies, so a page cut short by a killed sender reads as a complete page. The
 * reader can only tell them apart when the caller says what it meant to send:
 * `--expect-bytes N` and `--expect-sha256 HEX` name the size and SHA-256 of the
 * whole text. They are compared with the raw bytes read, before anything is
 * sent, so a refused input saves nothing and leaves its request_id unused. The
 * flags never reach the operation or the stored request.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { OperationError, opError } from '../core/ops/contract.ts';
import { usageError } from './cli-error.ts';

export interface InputExpectation { bytes?: number; sha256?: string }
export interface InputDigest { bytes: number; sha256: string }

const EXPECT_FLAG = /^(--expect-bytes|--expect-sha256)(?:=(.*))?$/s;

/** `--expect-bytes` / `--expect-sha256` (both spellings of a value) before a bare `--`: what they name, and the args without them. */
export function takeInputExpectation(args: readonly string[]): { expect: InputExpectation | null; rest: string[] } {
  const rest: string[] = [];
  const expect: InputExpectation = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') { rest.push(...args.slice(i)); break; }
    const flag = EXPECT_FLAG.exec(args[i]!);
    if (!flag) { rest.push(args[i]!); continue; }
    const value = (flag[2] ?? args[++i] ?? '').trim();
    if (flag[1] === '--expect-bytes') {
      expect.bytes = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(expect.bytes)) throw usageError(`--expect-bytes takes the size of the whole text in bytes, a whole number; got '${value}'.`, 'Pass the byte count of the text you send, for example --expect-bytes "$(wc -c < page.md)".');
    } else {
      expect.sha256 = value.toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(expect.sha256)) throw usageError(`--expect-sha256 takes the SHA-256 of the whole text as 64 hex characters; got '${value}'.`, 'Pass the hex digest alone, for example the first field of sha256sum page.md.');
    }
  }
  return { expect: expect.bytes === undefined && expect.sha256 === undefined ? null : expect, rest };
}

/** The flags describe text read from stdin or a file; text passed as an argument is already whole. */
export function inlineExpectationError(command: string): Error {
  return usageError('--expect-bytes and --expect-sha256 check text read from stdin or a file, not text passed as an argument.',
    `Pipe the text into gbrain ${command}, or drop those flags.`);
}

/** Refuses an input that is not the one the caller named. `requestId` is the ID the caller chose, still unused. */
export function assertExpectedInput(expect: InputExpectation | null | undefined, input: Uint8Array | InputDigest, label: string, requestId?: unknown): void {
  if (!expect) return;
  const bytes = input instanceof Uint8Array ? input.byteLength : input.bytes;
  const wrongSize = expect.bytes !== undefined && expect.bytes !== bytes;
  if (!wrongSize) {
    if (expect.sha256 === undefined) return;
    const actual = input instanceof Uint8Array ? createHash('sha256').update(input).digest('hex') : input.sha256;
    if (actual === expect.sha256) return;
  }
  throw opError('input_mismatch',
    wrongSize ? `${label} carried ${bytes} bytes, not the ${expect.bytes} bytes --expect-bytes names. Nothing was saved.`
      : `The ${bytes} bytes read from ${label} do not match --expect-sha256. Nothing was saved.`,
    `The text was probably cut short before gbrain read it all. Send the whole text again${typeof requestId === 'string' ? ` with the same request ID (${requestId}); it is still unused` : ''}.`);
}

export const isInputMismatch = (error: unknown): boolean => error instanceof OperationError && error.code === 'input_mismatch';

/** Size and SHA-256 of a file, read as a stream. */
export async function fileDigest(path: string, onChunk?: (chunk: Buffer) => void): Promise<InputDigest> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) { onChunk?.(chunk as Buffer); hash.update(chunk as Buffer); bytes += (chunk as Buffer).length; }
  return { bytes, sha256: hash.digest('hex') };
}

/**
 * Whether UTF-8 text stops inside a character: everything before the last one
 * to three bytes is valid UTF-8 and those bytes only start a character. Text in
 * another encoding can end in such a byte too, so this answers true only when
 * an earlier complete multi-byte character shows the text is UTF-8.
 */
export function endsMidCharacter(raw: Uint8Array): boolean {
  let lead = raw.length - 1;
  while (lead > raw.length - 3 && lead >= 0 && (raw[lead]! & 0xc0) === 0x80) lead--;
  if (lead < 0 || raw[lead]! < 0xc2 || raw[lead]! > 0xf4) return false;
  const whole = raw.subarray(0, lead);
  if (!whole.some(byte => byte >= 0x80)) return false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try { decoder.decode(whole); } catch { return false; }
  try { decoder.decode(raw); return false; } catch { /* the last character is incomplete or invalid */ }
  try { new TextDecoder('utf-8', { fatal: true }).decode(raw, { stream: true }); return true; } catch { return false; }
}

export function assertWholeCharacters(raw: Uint8Array, label: string, requestId?: unknown): void {
  if (!endsMidCharacter(raw)) return;
  throw opError('input_mismatch', `${label} ends in the middle of a character. Nothing was saved.`,
    `The text was probably cut short before gbrain read it all. Send the whole text again${typeof requestId === 'string' ? ` with the same request ID (${requestId}); it is still unused` : ''}.`);
}

/** Both checks: the text the caller named, and no character cut at its end. */
export function assertWholeText(expect: InputExpectation | null | undefined, raw: Uint8Array, label: string, requestId?: unknown): void {
  assertExpectedInput(expect, raw, label, requestId);
  assertWholeCharacters(raw, label, requestId);
}
