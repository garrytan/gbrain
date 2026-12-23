/**
 * archive-readers.ts — where the conversation archive reads sessions on this machine (GST-2768).
 *
 * One reader per harness root from harnessRoots() (Claude Code, Codex, OpenClaw files including the archived
 * .jsonl.reset.* / .jsonl.deleted.* variants, Hermes, Grok), parsed by the existing adapters, plus the OpenClaw
 * Gateway reader when the openclaw CLI is on PATH (or GBRAIN_OPENCLAW_GATEWAY_URL names a Gateway). A harness with
 * nothing on this machine is an informational line, never an error. Consumer chat apps have no local store: their
 * history arrives through gbrain connectors or an export.
 */

import { existsSync, lstatSync } from 'node:fs';
import { classifyItemFailure } from '../item-failure.ts';
import { detectAdapter, harnessRoots, type HarnessRoot } from './detect.ts';
import { discoverTranscriptFiles } from './discover.ts';
import { openclawGatewayReader } from './openclaw-gateway.ts';
import { archiveMessageId, type ArchiveConversation, type ArchiveReader } from './archive.ts';
import { daysOfMessages } from './archive-day.ts';
import { addScanOnlyTurn, scanOnlyTurns, setScanOnlyTurns, type ScanOnlyTurns } from './render.ts';
import { effectiveArchiveMaxBytes, isSqliteTranscriptFormat } from './byte-cap.ts';
import type { HermesSnapshotPool } from './hermes-snapshot.ts';
import { mergeMessageVoiceMetadata, type ParsedSession, type ParseSessionsOpts, type TranscriptFormat, type TranscriptMessage } from './types.ts';

const NO_SESSIONS = (harness: string) => 'no readable sessions for ' + harness + '; use gbrain connectors or an export with gbrain transcripts ingest';

export function fileReader(root: HarnessRoot): ArchiveReader {
  const present = existsSync(root.root);
  return {
    harness: root.format,
    name: root.format + '-files',
    ...(present ? {} : { unavailable: NO_SESSIONS(root.format) }),
    async *scan({ sinceMs, minMtimeMs, dayOf, maxBytes, snapshotPool, includeGuardian }) {
      const floor = minMtimeMs ?? sinceMs;
      const found = new Map<string, { harness: TranscriptFormat; sessionId: string; dayIds: Map<string, Set<string>>; newest?: string; paths: string[] }>();
      let readerErr: unknown;
      for (const file of discoverTranscriptFiles([root], { includeArchived: true, ...(includeGuardian ? { includeGuardian: true } : {}) })) {
        if (floor !== undefined) {
          try { if (lstatSync(file.path).mtimeMs < floor) continue; } catch { continue; }
        }
        try {
          for await (const session of parseFile(file.path, file.format, {
            strict: root.format === 'hermes',
            ...(maxBytes !== undefined ? { maxBytes } : {}),
            ...(snapshotPool ? { snapshotPool } : {}),
            ...(includeGuardian ? { includeGuardian: true } : {}),
          })) {
            const key = session.meta.harness + '\u0000' + session.meta.sessionId;
            const seen = found.get(key) ?? { harness: session.meta.harness, sessionId: session.meta.sessionId, dayIds: new Map<string, Set<string>>(), paths: [] };
            found.set(key, seen);
            if (!seen.paths.includes(file.path)) seen.paths.push(file.path);
            for (const [day, messages] of daysOfMessages(session.messages, dayOf)) {
              const ids = seen.dayIds.get(day) ?? new Set<string>();
              for (const m of messages) {
                ids.add(archiveMessageId(m));
                if (m.timestamp && (!seen.newest || m.timestamp > seen.newest)) seen.newest = m.timestamp;
              }
              seen.dayIds.set(day, ids);
            }
          }
        } catch (err) {
          if (classifyItemFailure(err).scope === 'run') throw err;
          if (readerErr === undefined) readerErr = err;
        }
      }
      for (const s of found.values()) {
        yield {
          harness: s.harness, conversationKey: s.sessionId, sessionId: s.sessionId, via: 'file' as const,
          days: [...s.dayIds.keys()], dayIds: Object.fromEntries([...s.dayIds].map(([d, ids]) => [d, [...ids]])), ...(s.newest ? { newest: s.newest } : {}),
          load: () => loadSession(s.harness, s.sessionId, s.paths, {
            ...(maxBytes !== undefined ? { maxBytes } : {}),
            ...(snapshotPool ? { snapshotPool } : {}),
            ...(includeGuardian ? { includeGuardian: true } : {}),
          }),
        };
      }
      if (readerErr !== undefined) throw readerErr;
    },
  };
}

export async function* parseFile(
  path: string,
  format: TranscriptFormat,
  opts: { strict?: boolean; maxBytes?: number; sessionId?: string; snapshotPool?: HermesSnapshotPool; includeGuardian?: boolean } = {},
): AsyncGenerator<ParsedSession> {
  const detected = detectAdapter(path, { explicitFormat: format });
  if (!detected.ok) return;
  const effectiveMaxBytes = effectiveArchiveMaxBytes(format, opts.maxBytes);
  const sqlite = isSqliteTranscriptFormat(format);
  const parseOpts: ParseSessionsOpts | undefined =
    effectiveMaxBytes !== undefined || opts.includeGuardian || (sqlite && (opts.sessionId !== undefined || opts.snapshotPool !== undefined))
      ? {
          ...(effectiveMaxBytes !== undefined ? { maxBytes: effectiveMaxBytes } : {}),
          ...(opts.includeGuardian ? { includeGuardian: true } : {}),
          ...(sqlite && opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
          ...(sqlite && opts.snapshotPool !== undefined ? { snapshotPool: opts.snapshotPool } : {}),
        }
      : undefined;
  const gen = parseOpts ? detected.adapter.parse(path, parseOpts) : detected.adapter.parse(path);
  try {
    let step = await gen.next();
    while (!step.done) {
      if (step.value.messages.length) yield step.value;
      step = await gen.next();
    }
    if (opts.strict) {
      const failure = step.value?.partialError ?? (step.value?.zeroSessionsReason?.startsWith('schema mismatch') ? step.value.zeroSessionsReason : undefined);
      if (failure) throw new Error(failure);
    }
  } catch (err) {
    if (opts.strict) throw err;
    // One unreadable or oversized file never stops the harness; ingest's drift report names it.
  }
}

/** One session read again from every file that holds it (live, rotated, reset, deleted), messages merged once each, oldest first. */
export async function loadSession(
  harness: TranscriptFormat,
  sessionId: string,
  paths: string[],
  opts: { maxBytes?: number; snapshotPool?: HermesSnapshotPool; includeGuardian?: boolean } = {},
): Promise<ArchiveConversation | null> {
  let meta: ParsedSession['meta'] | undefined;
  let metaNewest = '';
  const bases = new Set<ParsedSession['meta']['ownerBasis']>(), savedBases: typeof bases = new Set();
  const seen = new Map<string, TranscriptMessage>();
  const seenIdx = new Map<string, number>();
  const turns: ScanOnlyTurns = new Map();
  const messages: TranscriptMessage[] = [];
  const filteredIds = new Set<string>();
  let allMutableClean = paths.length > 0;
  for (const path of paths) {
    let matchedPath = false;
    for await (const session of parseFile(path, harness, {
      strict: harness === 'hermes',
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
      ...(harness === 'hermes' ? { sessionId } : {}),
      ...(opts.snapshotPool ? { snapshotPool: opts.snapshotPool } : {}),
      ...(opts.includeGuardian ? { includeGuardian: true } : {}),
    })) {
      if (session.meta.harness !== harness || session.meta.sessionId !== sessionId) continue;
      matchedPath = true;
      if ((session.meta.raw as { mutable_clean_parse?: unknown } | undefined)?.mutable_clean_parse !== true) {
        allMutableClean = false;
      }
      bases.add(session.meta.ownerBasis);
      savedBases.add(session.meta.savedOwnerBasis ?? session.meta.ownerBasis);
      const last = session.messages[session.messages.length - 1]?.timestamp ?? '';
      if (!meta || last > metaNewest) { meta = session.meta; metaNewest = last; }
      for (const m of session.messages) {
        const id = archiveMessageId(m);
        const existingIdx = seenIdx.get(id);
        if (existingIdx !== undefined) {
          const existing = messages[existingIdx]!;
          const merged = mergeMessageVoiceMetadata(existing, m);
          if (merged !== existing) {
            messages[existingIdx] = merged;
            seen.set(id, merged);
            const prevTurns = turns.get(existing);
            if (prevTurns) {
              turns.delete(existing);
              turns.set(merged, prevTurns);
            }
          }
          continue;
        }
        seen.set(id, m);
        seenIdx.set(id, messages.length);
        messages.push(m);
      }
      for (const [next, texts] of scanOnlyTurns(session) ?? []) {
        const retained = next && seen.get(archiveMessageId(next));
        for (const text of texts) addScanOnlyTurn(turns, retained, text);
      }
      for (const id of session.filteredMessageIds ?? []) filteredIds.add(id);
    }
    if (!matchedPath) allMutableClean = false;
  }
  if (!meta || messages.length === 0) return null;
  // GST-3216: the user turns are the owner's only when every file of the session says so on the same signal.
  // A Claude Code file that holds only a teammate's messages takes nothing from one the owner typed in (#12768).
  const { ownerBasis: _own, savedOwnerBasis: _saved, ...rest } = meta;
  const saved = savedBases.size === 1 ? [...savedBases][0] : undefined;
  const basis = bases.size === 1 ? [...bases][0] : harness === 'claude-code' ? saved : undefined;
  meta = { ...rest, ...(basis ? { ownerBasis: basis } : {}), ...(saved && saved !== basis ? { savedOwnerBasis: saved } : {}) };
  if (!allMutableClean && meta.raw && 'mutable_clean_parse' in meta.raw) {
    meta = { ...meta, raw: { ...meta.raw, mutable_clean_parse: false } };
  }
  messages.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  const session = { meta, messages, ...(filteredIds.size ? { filteredMessageIds: [...filteredIds] } : {}) };
  setScanOnlyTurns(session, turns);
  return { harness, conversationKey: sessionId, session, via: 'file' };
}

export function fileArchiveReaders(roots?: HarnessRoot[]): ArchiveReader[] {
  const readers = harnessRoots(roots).map(fileReader);
  const bun = (globalThis as { Bun?: { which?: (bin: string) => string | null } }).Bun;
  const gateway = !!process.env.GBRAIN_OPENCLAW_GATEWAY_URL || !!bun?.which?.('openclaw');
  readers.push(gateway ? openclawGatewayReader() : {
    harness: 'openclaw', name: 'openclaw-gateway', list: async () => [],
    unavailable: 'no OpenClaw Gateway on this machine (openclaw is not on PATH); OpenClaw conversations come only from its session files',
  });
  return readers;
}
