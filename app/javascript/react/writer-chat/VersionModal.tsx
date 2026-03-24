import React, { useState, useEffect, useCallback } from 'react';
import { Spinner } from './shared';
import { VersionEntry, VersionContent } from './types';
import { diffWords, diffLines, type Change } from 'diff';

interface VersionModalProps {
  versionId: number;
  mode: 'view' | 'compare';
  versions: VersionEntry[];
  postId: number;
  csrfToken: string;
  onClose: () => void;
}

interface VersionDetail {
  id: number;
  display_version: string;
  trigger: string;
  created_at: string;
  initiated_by: string | null;
  title: string;
  subtitle: string;
  tldr: string;
  body: string;
  channels: string[];
  edit_plan: Record<string, unknown> | null;
}

// ─── Diff rendering ───────────────────────────────────────────

function DiffDisplay({ before, after, mode }: { before: string; after: string; mode: 'words' | 'lines' }) {
  if (!before && !after) return <span className="text-hills/60 text-xs">—</span>;

  const changes: Change[] = mode === 'words'
    ? diffWords(before || '', after || '')
    : diffLines(before || '', after || '');

  return (
    <div className={mode === 'lines' ? 'font-mono text-xs leading-relaxed whitespace-pre-wrap' : ''}>
      {changes.map((part, i) => {
        if (part.added) {
          return <span key={i} className="bg-green-100 text-green-900">{part.value}</span>;
        }
        if (part.removed) {
          return <span key={i} className="bg-red-100 text-red-900 line-through">{part.value}</span>;
        }
        return <span key={i}>{part.value}</span>;
      })}
    </div>
  );
}

// ─── Main Modal ───────────────────────────────────────────────

export function VersionModal({
  versionId,
  mode: initialMode,
  versions,
  postId,
  csrfToken,
  onClose,
}: VersionModalProps) {
  const [mode, setMode] = useState<'view' | 'compare'>(initialMode);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [versionDetail, setVersionDetail] = useState<VersionDetail | null>(null);
  const [diffData, setDiffData] = useState<{ from: VersionContent; to: VersionContent } | null>(null);
  const [compareFromId, setCompareFromId] = useState<string>(String(versionId));
  const [compareToId, setCompareToId] = useState<string>('current');

  // Keyboard: Escape closes
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose]);

  const fetchVersion = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/admin/posts/${postId}/post_versions/${versionId}.json`, {
        headers: { 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' },
      });
      if (!res.ok) throw new Error(`Failed to load version (${res.status})`);
      const data = await res.json();
      setVersionDetail(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load version');
    } finally {
      setLoading(false);
    }
  }, [postId, versionId, csrfToken]);

  const fetchDiff = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/admin/posts/${postId}/post_versions/diff.json?from=${compareFromId}&to=${compareToId}`,
        { headers: { 'X-CSRF-Token': csrfToken, 'Accept': 'application/json' } }
      );
      if (!res.ok) throw new Error(`Failed to load diff (${res.status})`);
      const data = await res.json();
      setDiffData(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load diff');
    } finally {
      setLoading(false);
    }
  }, [postId, compareFromId, compareToId, csrfToken]);

  useEffect(() => {
    if (mode === 'view') fetchVersion();
    else fetchDiff();
  }, [mode, fetchVersion, fetchDiff]);

  // Refetch diff when selectors change
  useEffect(() => {
    if (mode === 'compare') fetchDiff();
  }, [compareFromId, compareToId]);

  const versionInfo = versions.find(v => v.id === versionId);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="bg-white rounded-xl w-[95%] md:w-[85%] md:max-w-[900px] max-h-[90vh] flex flex-col shadow-2xl">
        {/* Header */}
        <div className="flex items-center gap-3 px-5 py-3 border-b border-fog-dark/50 shrink-0">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-earth-dark">
                {versionInfo?.display_version || `Version`}
              </span>
              {versionInfo && (
                <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium ${
                  versionInfo.trigger === 'writer_chat' ? 'bg-bridge/10 text-bridge-dark'
                  : versionInfo.trigger === 'regeneration' ? 'bg-blue-100 text-blue-700'
                  : 'bg-fog text-hills'
                }`}>
                  {versionInfo.trigger.replace(/_/g, ' ')}
                </span>
              )}
            </div>
            {versionInfo?.created_at && (
              <p className="text-[10px] text-hills mt-0.5">
                {new Date(versionInfo.created_at).toLocaleString()}
                {versionInfo.initiated_by && ` · by ${versionInfo.initiated_by}`}
              </p>
            )}
          </div>

          {/* Mode toggle */}
          <div className="flex bg-fog rounded-lg p-0.5">
            <button
              onClick={() => setMode('view')}
              className={`px-3 py-1 text-xs font-medium rounded transition-colors ${
                mode === 'view' ? 'bg-white text-earth-dark shadow-sm' : 'text-hills hover:text-earth'
              }`}
            >
              View
            </button>
            <button
              onClick={() => setMode('compare')}
              className={`px-3 py-1 text-xs font-medium rounded transition-colors ${
                mode === 'compare' ? 'bg-white text-earth-dark shadow-sm' : 'text-hills hover:text-earth'
              }`}
            >
              Compare
            </button>
          </div>

          <button
            onClick={onClose}
            className="text-hills hover:text-earth-dark p-1 transition-colors"
          >
            <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12"/>
            </svg>
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5">
          {loading && (
            <div className="flex items-center justify-center py-12">
              <Spinner className="h-6 w-6 text-hills" />
            </div>
          )}

          {error && (
            <div className="flex flex-col items-center justify-center py-12">
              <p className="text-sm text-red-600 mb-3">{error}</p>
              <button
                onClick={() => mode === 'view' ? fetchVersion() : fetchDiff()}
                className="text-xs font-medium text-bridge hover:text-bridge-dark"
              >
                Retry
              </button>
            </div>
          )}

          {!loading && !error && mode === 'view' && versionDetail && (
            <div className="space-y-4">
              <div>
                <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">Title</p>
                <p className="text-sm font-semibold text-earth-dark">{versionDetail.title || '—'}</p>
              </div>
              {versionDetail.subtitle && (
                <div>
                  <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">Subtitle</p>
                  <p className="text-sm text-earth">{versionDetail.subtitle}</p>
                </div>
              )}
              {versionDetail.tldr && (
                <div>
                  <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">TLDR</p>
                  <p className="text-xs text-earth leading-relaxed">{versionDetail.tldr}</p>
                </div>
              )}
              {versionDetail.body && (
                <div>
                  <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">Body</p>
                  <div className="text-xs text-earth leading-relaxed whitespace-pre-wrap font-mono bg-fog/30 p-3 rounded-lg max-h-[400px] overflow-y-auto">
                    {versionDetail.body}
                  </div>
                </div>
              )}
              {versionDetail.channels && versionDetail.channels.length > 0 && (
                <div>
                  <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">Channels</p>
                  <div className="flex flex-wrap gap-1">
                    {versionDetail.channels.map((ch, i) => (
                      <span key={i} className="text-[10px] px-1.5 py-0.5 bg-fog rounded text-hills">{ch}</span>
                    ))}
                  </div>
                </div>
              )}
              {versionDetail.edit_plan && (
                <div>
                  <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">Edit Plan</p>
                  <div className="bg-bridge/5 border border-bridge/20 rounded-lg p-3">
                    <p className="text-xs font-medium text-earth-dark">
                      {(versionDetail.edit_plan as Record<string, string>).notes_summary || '—'}
                    </p>
                    <p className="text-[10px] text-hills mt-0.5">
                      Strategy: {(versionDetail.edit_plan as Record<string, string>).strategy || '—'}
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}

          {!loading && !error && mode === 'compare' && (
            <div className="space-y-4">
              {/* Version selectors */}
              <div className="flex items-center gap-2 text-xs">
                <span className="text-hills font-medium">Compare</span>
                <select
                  value={compareFromId}
                  onChange={(e) => setCompareFromId(e.target.value)}
                  className="border border-fog-dark rounded px-2 py-1 text-xs text-earth bg-white"
                >
                  {versions.map(v => (
                    <option key={v.id} value={String(v.id)}>{v.display_version}</option>
                  ))}
                  <option value="current">Current</option>
                </select>
                <span className="text-hills">with</span>
                <select
                  value={compareToId}
                  onChange={(e) => setCompareToId(e.target.value)}
                  className="border border-fog-dark rounded px-2 py-1 text-xs text-earth bg-white"
                >
                  {versions.map(v => (
                    <option key={v.id} value={String(v.id)}>{v.display_version}</option>
                  ))}
                  <option value="current">Current</option>
                </select>
              </div>

              {/* Legend */}
              <div className="flex gap-3 text-[10px]">
                <span className="flex items-center gap-1">
                  <span className="w-3 h-3 rounded bg-green-100 border border-green-200" /> Added
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-3 h-3 rounded bg-red-100 border border-red-200" /> Removed
                </span>
              </div>

              {diffData && (
                <div className="space-y-4">
                  <div>
                    <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">
                      Title ({diffData.from.label} → {diffData.to.label})
                    </p>
                    <DiffDisplay
                      before={diffData.from.title || ''}
                      after={diffData.to.title || ''}
                      mode="words"
                    />
                  </div>
                  <div>
                    <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">Subtitle</p>
                    <DiffDisplay
                      before={diffData.from.subtitle || ''}
                      after={diffData.to.subtitle || ''}
                      mode="words"
                    />
                  </div>
                  <div>
                    <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">TLDR</p>
                    <DiffDisplay
                      before={diffData.from.tldr || ''}
                      after={diffData.to.tldr || ''}
                      mode="words"
                    />
                  </div>
                  <div>
                    <p className="text-[10px] font-medium text-hills uppercase tracking-wide mb-1">Body</p>
                    <div className="bg-fog/30 p-3 rounded-lg max-h-[400px] overflow-y-auto">
                      <DiffDisplay
                        before={diffData.from.body || ''}
                        after={diffData.to.body || ''}
                        mode="lines"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
