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
import { collectScanContextDigests, finalizeScanContextSig } from './archive-day.ts';
import { addScanOnlyTurn, scanOnlyTurns, setScanOnlyTurns, type ScanOnlyTurns } from './render.ts';
import type { ParsedSession, TranscriptCodingSignal, TranscriptFormat, TranscriptMessage } from './types.ts';

const NO_SESSIONS = (harness: string) => 'no readable sessions for ' + harness + '; use gbrain connectors or an export with gbrain transcripts ingest';

export function fileReader(root: HarnessRoot): ArchiveReader {
  const present = existsSync(root.root);
  return {
    harness: root.format,
    name: root.format + '-files',
    ...(present ? {} : { unavailable: NO_SESSIONS(root.format) }),
    async *scan({ sinceMs, minMtimeMs, dayOf }) {
      const floor = minMtimeMs ?? sinceMs;
      const found = new Map<string, { harness: TranscriptFormat; sessionId: string; dayIds: Map<string, Set<string>>; contextDigests: Set<string>; newest?: string; paths: string[] }>();
      let readerErr: unknown;
      for (const file of discoverTranscriptFiles([root], { includeArchived: true })) {
        if (floor !== undefined) {
          try { if (lstatSync(file.path).mtimeMs < floor) continue; } catch { continue; }
        }
        try {
          for await (const session of parseFile(file.path, file.format, { strict: root.format === 'hermes' })) {
            const key = session.meta.harness + '\u0000' + session.meta.sessionId;
            const seen = found.get(key) ?? { harness: session.meta.harness, sessionId: session.meta.sessionId, dayIds: new Map<string, Set<string>>(), contextDigests: new Set<string>(), paths: [] };
            found.set(key, seen);
            if (!seen.paths.includes(file.path)) seen.paths.push(file.path);
            for (const m of session.messages) {
              if (!m.timestamp) continue;
              const day = dayOf(m.timestamp);
              const ids = seen.dayIds.get(day) ?? new Set<string>();
              seen.dayIds.set(day, ids.add(archiveMessageId(m)));
              if (!seen.newest || m.timestamp > seen.newest) seen.newest = m.timestamp;
            }
            collectScanContextDigests(session, seen.contextDigests);
          }
        } catch (err) {
          if (classifyItemFailure(err).scope === 'run') throw err;
          if (readerErr === undefined) readerErr = err;
        }
      }
      for (const s of found.values()) {
        const scanContextSig = finalizeScanContextSig(s.contextDigests);
        yield {
          harness: s.harness, conversationKey: s.sessionId, sessionId: s.sessionId, via: 'file' as const,
          days: [...s.dayIds.keys()], dayIds: Object.fromEntries([...s.dayIds].map(([d, ids]) => [d, [...ids]])), ...(s.newest ? { newest: s.newest } : {}),
          ...(scanContextSig ? { scanContextSig } : {}),
          load: () => loadSession(s.harness, s.sessionId, s.paths),
        };
      }
      if (readerErr !== undefined) throw readerErr;
    },
  };
}

export async function* parseFile(path: string, format: TranscriptFormat, opts: { strict?: boolean } = {}): AsyncGenerator<ParsedSession> {
  const detected = detectAdapter(path, { explicitFormat: format });
  if (!detected.ok) return;
  const gen = detected.adapter.parse(path);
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
export async function loadSession(harness: TranscriptFormat, sessionId: string, paths: string[]): Promise<ArchiveConversation | null> {
  let meta: ParsedSession['meta'] | undefined;
  let metaNewest = '';
  const bases = new Set<string | undefined>();
  const seen = new Map<string, TranscriptMessage>();
  const turns: ScanOnlyTurns = new Map();
  const messages: TranscriptMessage[] = [];
  const seenSignals = new Set<string>();
  const codingSignals: TranscriptCodingSignal[] = [];
  const filteredIds = new Set<string>();
  let allMutableClean = paths.length > 0;
  for (const path of paths) {
    let matchedPath = false;
    for await (const session of parseFile(path, harness)) {
      if (session.meta.harness !== harness || session.meta.sessionId !== sessionId) continue;
      matchedPath = true;
      if ((session.meta.raw as { mutable_clean_parse?: unknown } | undefined)?.mutable_clean_parse !== true) {
        allMutableClean = false;
      }
      bases.add(session.meta.ownerBasis);
      const last = session.messages[session.messages.length - 1]?.timestamp ?? '';
      if (!meta || last > metaNewest) { meta = session.meta; metaNewest = last; }
      for (const m of session.messages) {
        const id = archiveMessageId(m);
        if (seen.has(id)) continue;
        seen.set(id, m);
        messages.push(m);
      }
      for (const sig of session.codingSignals ?? []) {
        const sigKey = sig.kind + '\u0000' + sig.timestamp + '\u0000' + sig.value + '\u0000' + (sig.outcome ?? '');
        if (seenSignals.has(sigKey)) continue;
        seenSignals.add(sigKey);
        codingSignals.push(sig);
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
  if (bases.size !== 1) { const { ownerBasis: _mixed, ...rest } = meta; meta = rest; }
  if (!allMutableClean && meta.raw && 'mutable_clean_parse' in meta.raw) {
    meta = { ...meta, raw: { ...meta.raw, mutable_clean_parse: false } };
  }
  messages.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  codingSignals.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  const session: ParsedSession = {
    meta,
    messages,
    ...(codingSignals.length ? { codingSignals } : {}),
    ...(filteredIds.size ? { filteredMessageIds: [...filteredIds] } : {}),
  };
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
