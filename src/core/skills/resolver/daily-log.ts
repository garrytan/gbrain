/**
 * The resolver's logs under skill-index/logs/: one file per UTC day
 * (`lane-2026-11-10.jsonl`, `resolver-2026-11-10.log`), kept 14 days. The
 * first write of a day deletes that log's files older than that, and the
 * undated file earlier releases wrote. A day stops growing at 2 MB. Lines
 * carry what the callers write (outcomes, codes, durations, scrubbed stack
 * frames), never turn text. Leaf module.
 */
import { appendFileSync, closeSync, constants as fsConstants, fstatSync, openSync, readdirSync, readSync, statSync, unlinkSync } from 'node:fs';
import { appendFile, readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export const DAILY_LOG_KEEP_DAYS = 14;
export const DAILY_LOG_DAY_CAP_BYTES = 2 * 1024 * 1024;

export interface DailyLog { prefix: string; ext: string }
export const LANE_LOG: DailyLog = { prefix: 'lane', ext: '.jsonl' };
export const OPENCLAW_LOG: DailyLog = { prefix: 'openclaw', ext: '.jsonl' };
export const RESOLVER_LOG: DailyLog = { prefix: 'resolver', ext: '.log' };

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const dailyLogFile = (log: DailyLog, ms: number) => `${log.prefix}-${day(ms)}${log.ext}`;

/** The log's files in `names` that fall out of the window on day `ms`, plus the undated legacy file. */
function expired(log: DailyLog, names: string[], ms: number): string[] {
  const oldest = day(ms - (DAILY_LOG_KEEP_DAYS - 1) * 86_400_000);
  const dayOf = (n: string) => {
    const mid = n.startsWith(`${log.prefix}-`) && n.endsWith(log.ext) ? n.slice(log.prefix.length + 1, -log.ext.length) : null;
    return mid !== null && /^\d{4}-\d{2}-\d{2}$/.test(mid) ? mid : '9999';
  };
  return names.filter(n => n === `${log.prefix}${log.ext}` || dayOf(n) < oldest);
}

export async function appendDailyLog(dir: string, log: DailyLog, line: string, now = Date.now()): Promise<void> {
  const p = join(dir, dailyLogFile(log, now));
  let size = -1;
  try { size = (await stat(p)).size; } catch { /* first write today */ }
  if (size >= DAILY_LOG_DAY_CAP_BYTES) return;
  if (size < 0) for (const n of expired(log, await readdir(dir).catch(() => []), now)) await unlink(join(dir, n)).catch(() => {});
  await appendFile(p, line, { mode: 0o600 });
}

export function appendDailyLogSync(dir: string, log: DailyLog, line: string, now = Date.now()): void {
  const p = join(dir, dailyLogFile(log, now));
  let size = -1;
  try { size = statSync(p).size; } catch { /* first write today */ }
  if (size >= DAILY_LOG_DAY_CAP_BYTES) return;
  if (size < 0) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { /* none */ }
    for (const n of expired(log, names, now)) { try { unlinkSync(join(dir, n)); } catch { /* gone */ } }
  }
  appendFileSync(p, line, { mode: 0o600 });
}

function readTailBytes(path: string, maxBytes: number): Buffer | null {
  if (maxBytes <= 0) return Buffer.alloc(0);
  let fd = -1;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, maxBytes);
    if (len <= 0) return Buffer.alloc(0);
    const buf = Buffer.alloc(len);
    const pos = st.size - len;
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, pos + off);
      if (n <= 0) break;
      off += n;
    }
    return off === len ? buf : buf.subarray(0, off);
  } catch { // silent-read-ok: missing or unreadable daily log file means no turns logged on that UTC day
    return null;
  }
  finally { if (fd >= 0) try { closeSync(fd); } catch { /* ignore */ } }
}

/** The last `maxBytes` bytes of today's and yesterday's files, oldest first (null when neither exists). Uses bounded positional tail reads so large uncapped logs never load whole files into memory. */
export function readRecentDailyLog(dir: string, log: DailyLog, maxBytes: number, now = Date.now()): string | null {
  const cap = Math.max(0, Math.floor(maxBytes));
  const today = readTailBytes(join(dir, dailyLogFile(log, now)), cap);
  const remaining = Math.max(0, cap - (today?.length ?? 0));
  const yesterday = remaining > 0 ? readTailBytes(join(dir, dailyLogFile(log, now - 86_400_000)), remaining) : null;
  if (today === null && yesterday === null) return null;
  const chunks: Buffer[] = [];
  if (yesterday && yesterday.length > 0) chunks.push(yesterday);
  if (today && today.length > 0) chunks.push(today);
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
}
