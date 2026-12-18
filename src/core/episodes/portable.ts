import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { digest, failure, parsePolicy, record, requireValid, timestamp, token } from './validate.ts';
import type { EpisodeEvent, EpisodePolicy, EpisodeRead, EpisodeSlice } from './types.ts';

export async function boundedFile(path: string, maxBytes = 1048576) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    requireValid(stat.isFile());
    if (stat.size > maxBytes) {
      const mib = maxBytes / 1048576;
      throw failure('episodes_invalid', `${basename(path)} is ${stat.size} bytes; an episode input file is read only up to ` +
        `${maxBytes} bytes (${Number.isInteger(mib) ? mib : mib.toFixed(2)} MiB).`);
    }
    const bytes = Buffer.alloc(maxBytes + 1);
    let end = 0;
    while (end < bytes.length) {
      const read = await handle.read(bytes, end, bytes.length - end, end);
      if (!read.bytesRead) break;
      end += read.bytesRead;
    }
    requireValid(end === stat.size);
    return bytes.subarray(0, end).toString('utf8');
  } finally {
    await handle.close();
  }
}

export function parseObject(text: string) {
  const data: unknown = JSON.parse(text);
  requireValid(record(data));
  return data;
}

async function anchor(file: Awaited<ReturnType<typeof open>>, pos: number) {
  const size = Math.min(pos, 256);
  const buf = Buffer.alloc(size);
  const read = await file.read(buf, 0, size, pos - size);
  requireValid(read.bytesRead === size);
  return createHash('sha256').update(buf).digest('hex');
}

export async function portableSlice(req: EpisodeRead): Promise<EpisodeSlice> {
  const file = await open(req.input.path!, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    requireValid(stat.isFile());
    const generation = `${stat.dev}:${stat.ino}`;
    const start = Number(req.cursor.offset ?? 0);
    const result: EpisodeSlice = { events: [], cursor: req.cursor, gaps: {}, bytes: 0, more: false };
    if (req.cursor.generation && (req.cursor.generation !== generation || start > stat.size || req.cursor.anchor !== await anchor(file, start))) {
      return { ...result, retry: 'generation_changed' };
    }
    if (req.live && req.cursor.fence === true) {
      const last = Buffer.alloc(1);
      if (stat.size) await file.read(last, 0, 1, stat.size - 1);
      return { ...result, cursor: { offset: stat.size, generation, anchor: await anchor(file, stat.size), discard: stat.size > 0 && last[0] !== 10 } };
    }
    const buffer = Buffer.alloc(Math.min(stat.size - start, req.maxBytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    result.bytes = bytesRead;
    let pos = 0;
    let discard = req.cursor.discard === true;
    const atEof = start + bytesRead >= stat.size;
    let unterminatedLiveTail = false;
    for (let i = 0; i < req.maxEvents && pos < bytesRead && Date.now() < req.deadline; i++) {
      const end = buffer.indexOf(10, pos);
      if (end < 0 || end >= bytesRead) {
        if (discard || bytesRead - pos > 65536) {
          if (!discard) result.gaps.oversize = (result.gaps.oversize ?? 0) + 1;
          pos = bytesRead;
          discard = true;
        } else if (atEof && !req.live) {
          try {
            const row = parseObject(buffer.toString('utf8', pos, bytesRead));
            if (timestamp(row.occurred_at) && (Date.parse(row.occurred_at) < Date.parse(req.since) || Date.parse(row.occurred_at) > Date.parse(req.until))) {
              result.gaps.out_of_range = (result.gaps.out_of_range ?? 0) + 1;
            } else result.events.push(row as unknown as EpisodeEvent);
          } catch {
            result.gaps.malformed = (result.gaps.malformed ?? 0) + 1;
          }
          pos = bytesRead;
          discard = false;
        } else if (atEof && req.live) {
          unterminatedLiveTail = true;
        }
        break;
      }
      if (!discard && end - pos > 65536) result.gaps.oversize = (result.gaps.oversize ?? 0) + 1;
      else if (!discard) {
        try {
          const row = parseObject(buffer.toString('utf8', pos, end));
          if (timestamp(row.occurred_at) && !req.live && (Date.parse(row.occurred_at) < Date.parse(req.since) || Date.parse(row.occurred_at) > Date.parse(req.until))) {
            result.gaps.out_of_range = (result.gaps.out_of_range ?? 0) + 1;
          } else result.events.push(row as unknown as EpisodeEvent);
        } catch {
          result.gaps.malformed = (result.gaps.malformed ?? 0) + 1;
        }
      }
      discard = false;
      pos = end + 1;
    }
    const offset = start + pos;
    result.more = offset < stat.size && !unterminatedLiveTail;
    result.cursor = { generation, offset, anchor: await anchor(file, offset), discard };
    return result;
  } finally {
    await file.close();
  }
}

export interface Fixture {
  policy: EpisodePolicy;
  fingerprint: string;
  asOf?: string;
  events: EpisodeEvent[];
  available: Map<string, string>;
}

export async function loadFixture(path: string, source: string, project: string, through: string): Promise<Fixture> {
  requireValid(timestamp(through));
  const manifestText = await boundedFile(path);
  const manifest = parseObject(manifestText);
  requireValid(manifest.schema_version === 'engineering-fixture/v1' && manifest.source_id === source && manifest.project === project);
  requireValid(timestamp(manifest.from) && timestamp(manifest.until) && Date.parse(manifest.from) <= Date.parse(manifest.until));
  requireValid(manifest.file === 'events.jsonl' && Array.isArray(manifest.releases));
  const eventsPath = join(dirname(resolve(path)), manifest.file);
  const raw = await boundedFile(eventsPath);
  const available = new Map<string, string>();
  const streams = new Map<string, string>();
  for (const entry of manifest.releases) {
    requireValid(record(entry) && token(entry.event_id) && timestamp(entry.first_available_at) &&
      token(entry.producer_stream) && !streams.has(entry.event_id));
    streams.set(entry.event_id, entry.producer_stream);
    if (Date.parse(entry.first_available_at) <= Date.parse(through)) available.set(entry.event_id, entry.first_available_at);
  }
  const rows = new Map<string, EpisodeEvent>();
  for (const line of raw.trimEnd().split('\n')) {
    requireValid(Buffer.byteLength(line) <= 65536);
    const row = parseObject(line);
    requireValid(token(row.event_id));
    if (!available.has(row.event_id)) continue;
    requireValid(row.producer_stream === streams.get(row.event_id) && !rows.has(row.event_id));
    if (timestamp(row.occurred_at)) {
      const time = Date.parse(row.occurred_at);
      requireValid(time >= Date.parse(manifest.from) && time <= Date.parse(manifest.until) && time <= Date.parse(available.get(row.event_id)!));
    }
    rows.set(row.event_id, row as unknown as EpisodeEvent);
  }
  if (rows.size !== available.size) throw failure('episodes_invalid');
  const policy = parsePolicy({
    source_id: source, project, tenant: manifest.tenant, room: manifest.room, dictionary: manifest.dictionary, readers: [],
    ...(manifest.retained_events !== undefined ? { retained_events: manifest.retained_events } : {}),
    ...(manifest.daily_events !== undefined ? { daily_events: manifest.daily_events } : {}),
    ...(manifest.daily_bytes !== undefined ? { daily_bytes: manifest.daily_bytes } : {}),
    ...(manifest.retained_bytes !== undefined ? { retained_bytes: manifest.retained_bytes } : {}),
    ...(manifest.retention_days !== undefined ? { retention_days: manifest.retention_days } : {}),
    inputs: ['main', 'check'].map(id => ({ id, origin: 'portable', producer: `prod-${id}`, principal: `p-${id}`, verifier: id === 'check', path: eventsPath })),
  });
  const events = [...available.keys()].map(id => rows.get(id)!);
  requireValid(events.every(row => row.producer_stream === 'main' || row.producer_stream === 'check'));
  return { policy, asOf: through, fingerprint: digest(JSON.stringify([digest(manifestText), digest(raw), through])), events, available };
}
