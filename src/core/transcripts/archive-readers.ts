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
import { basename } from 'node:path';
import { showedPrivateNotes } from '../context/private-notes-mark.ts';
import { classifyItemFailure } from '../item-failure.ts';
import { detectAdapter, harnessRoots, type HarnessRoot } from './detect.ts';
import { codexArchivedSibling, discoverTranscriptFiles } from './discover.ts';
import { openclawGatewayReader } from './openclaw-gateway.ts';
import { archiveMessageId, type ArchiveConversation, type ArchiveReader, type ArchiveScanOpts } from './archive.ts';
import { addScanOnlyTurn, scanOnlyTurns, setScanOnlyTurns, type ScanOnlyTurns } from './render.ts';
import { effectiveArchiveMaxBytes, isReadInPieces, isSqliteTranscriptFormat } from './byte-cap.ts';
import type { HermesSnapshotPool } from './hermes-snapshot.ts';
import { unreadBySize, type UnreadKind } from './archive-unread.ts';
import { TRANSCRIPT_JSONL_HARD_CAP, filteredMessages, mergeMessageVoiceMetadata, setFilteredMessages, type ParsedSession, type ParseSessionsOpts, type TranscriptFormat, type TranscriptMessage } from './types.ts';

const NO_SESSIONS = (harness: string) => 'no readable sessions for ' + harness + '; use gbrain connectors or an export with gbrain transcripts ingest';

export function fileReader(root: HarnessRoot): ArchiveReader {
  const archived = root.format === 'codex' ? codexArchivedSibling(root.root) : undefined;
  const present = existsSync(root.root) || (archived !== undefined && existsSync(archived));
  return {
    harness: root.format,
    name: root.format + '-files',
    ...(present ? {} : { unavailable: NO_SESSIONS(root.format) }),
    async *scan({ sinceMs, minMtimeMs, everyGrokLog, dayOf, maxBytes, snapshotPool, includeGuardian, pinDays, onUnread, longFilesOnly }) {
      const floor = everyGrokLog && root.format === 'grok' ? undefined : minMtimeMs ?? sinceMs;
      const found = new Map<string, { harness: TranscriptFormat; sessionId: string; dayIds: Map<string, Set<string>>; newest?: string; paths: string[] }>();
      let readerErr: unknown;
      if (longFilesOnly && root.format !== 'openclaw' && !isReadInPieces(root.format)) return;
      const files = discoverTranscriptFiles([root], { includeArchived: true, onUnreadable: () => onUnread?.('skipped'), ...(includeGuardian ? { includeGuardian: true } : {}) });
      // A session moved between folders keeps its file name, so a shorter file of the same name can hold more of it.
      const long = new Set(files.filter(f => f.bytes > TRANSCRIPT_JSONL_HARD_CAP).map(f => basename(f.path)));
      for (const file of files) {
        if (longFilesOnly && root.format !== 'openclaw' && !long.has(basename(file.path))) continue;
        if (floor !== undefined) {
          try {
            if (lstatSync(file.path).mtimeMs < floor) {
              const unread = unreadBySize(file.format, file.bytes, maxBytes);
              if (unread) onUnread?.(unread);
              continue;
            }
          } catch { continue; }
        }
        try {
          for await (const session of parseFile(file.path, file.format, {
            strict: root.format === 'hermes',
            ...(maxBytes !== undefined ? { maxBytes } : {}),
            ...(snapshotPool ? { snapshotPool } : {}),
            ...(includeGuardian ? { includeGuardian: true } : {}),
            ...(onUnread ? { onUnread } : {}),
          })) {
            await pinDays?.(session);
            const key = session.meta.harness + '\u0000' + session.meta.sessionId;
            const seen = found.get(key) ?? { harness: session.meta.harness, sessionId: session.meta.sessionId, dayIds: new Map<string, Set<string>>(), paths: [] };
            found.set(key, seen);
            if (!seen.paths.includes(file.path)) seen.paths.push(file.path);
            for (const m of session.messages) {
              if (!m.timestamp) continue;
              const day = dayOf(m.timestamp);
              const ids = seen.dayIds.get(day) ?? new Set<string>();
              seen.dayIds.set(day, ids.add(archiveMessageId(m)));
              if (!seen.newest || m.timestamp > seen.newest) seen.newest = m.timestamp;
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
            ...(pinDays ? { pinDays } : {}),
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
  opts: { strict?: boolean; maxBytes?: number; sessionId?: string; snapshotPool?: HermesSnapshotPool; includeGuardian?: boolean; onUnread?: (kind: UnreadKind) => void } = {},
): AsyncGenerator<ParsedSession> {
  const detected = detectAdapter(path, { explicitFormat: format });
  if (!detected.ok) return;
  const effectiveMaxBytes = effectiveArchiveMaxBytes(format, opts.maxBytes);
  const sqlite = isSqliteTranscriptFormat(format);
  const parseOpts: ParseSessionsOpts | undefined =
    format === 'gemini-cli' || effectiveMaxBytes !== undefined || opts.includeGuardian || (sqlite && (opts.sessionId !== undefined || opts.snapshotPool !== undefined))
      ? {
          ...(effectiveMaxBytes !== undefined ? { maxBytes: effectiveMaxBytes } : {}),
          ...(opts.includeGuardian ? { includeGuardian: true } : {}),
          ...(format === 'gemini-cli' ? { stalePairCopy: true } : {}),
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
    if (step.value?.truncated) opts.onUnread?.('cut');
    if (opts.strict) {
      const failure = step.value?.partialError ?? (step.value?.zeroSessionsReason?.startsWith('schema mismatch') ? step.value.zeroSessionsReason : undefined);
      if (failure) throw new Error(failure);
    }
  } catch (err) {
    if (opts.strict) throw err;
    // One unreadable or oversized file never stops the harness; the run and doctor count it, unless it was deleted meanwhile.
    if (existsSync(path)) opts.onUnread?.('skipped');
  }
}

/** One session read again from every file that holds it (live, rotated, reset, deleted), messages merged once each, oldest first. */
export async function loadSession(
  harness: TranscriptFormat,
  sessionId: string,
  paths: string[],
  opts: { maxBytes?: number; snapshotPool?: HermesSnapshotPool; includeGuardian?: boolean; pinDays?: ArchiveScanOpts['pinDays'] } = {},
): Promise<ArchiveConversation | null> {
  let meta: ParsedSession['meta'] | undefined;
  let metaNewest = '';
  const bases = new Set<ParsedSession['meta']['ownerBasis']>();
  const seen = new Map<string, TranscriptMessage>();
  const seenIdx = new Map<string, number>();
  const turns: ScanOnlyTurns = new Map();
  const messages: TranscriptMessage[] = [];
  const filteredIds = new Set<string>();
  const removed: TranscriptMessage[] = [];
  for (const path of paths) {
    for await (const session of parseFile(path, harness, {
      strict: harness === 'hermes',
      ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
      ...(harness === 'hermes' ? { sessionId } : {}),
      ...(opts.snapshotPool ? { snapshotPool: opts.snapshotPool } : {}),
      ...(opts.includeGuardian ? { includeGuardian: true } : {}),
    })) {
      if (session.meta.harness !== harness || session.meta.sessionId !== sessionId) continue;
      await opts.pinDays?.(session);
      // #12768: a file with only a teammate's messages says nothing about the turns in the session's other files. A tool's
      // result is a user-role turn too, so where nobody typed (`savedOwnerBasis`) such turns don't count.
      const onlyAgents = session.messages.some(m => m.fromAgent) && (session.meta.savedOwnerBasis !== undefined || !session.messages.some(m => m.role === 'user' && !m.fromAgent));
      if (session.meta.ownerBasis || !onlyAgents) bases.add(session.meta.ownerBasis);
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
      removed.push(...filteredMessages(session));
    }
  }
  if (!meta || messages.length === 0) return null;
  // GST-3216: the user turns are the owner's only when every file of the session says so on the same signal.
  const { ownerBasis: _own, ...rest } = meta, [basis] = bases;
  const privateNotes = paths.some(path => showedPrivateNotes(harness, path));
  messages.sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  const session: ParsedSession = { meta: { ...rest, ...(bases.size === 1 && basis ? { ownerBasis: basis } : {}), ...(privateNotes ? { privateNotes } : {}) }, messages, ...(filteredIds.size ? { filteredMessageIds: [...filteredIds] } : {}) };
  setScanOnlyTurns(session, turns);
  setFilteredMessages(session, removed.filter(m => !seen.has(archiveMessageId(m))));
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
