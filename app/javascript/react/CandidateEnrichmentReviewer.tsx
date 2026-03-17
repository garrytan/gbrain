import React, { useState, useEffect, useRef, useCallback } from 'react';
import { mountReactComponent } from './shared/reactMount';
import { apiFetch, statusIcon, statusColor } from './shared/helpers';

// ─── Types ──────────────────────────────────────────────────────

interface EnrichmentRun {
  id: number;
  status: string;
  total_count: number;
  generated_count: number;
  skipped_count: number;
  approved_count: number;
  election_name: string;
  [key: string]: unknown;
}

interface CandidateSummary {
  id: number;
  person_name: string;
  race_name: string;
  bio_status: string;
}

interface CandidateDetail extends CandidateSummary {
  bio: string | null;
  photo_url: string | null;
  ballotpedia_url: string | null;
  campaign_website: string | null;
  vote_smart_data: Record<string, unknown>;
  data_sources: Record<string, unknown>;
  education: unknown[];
  previous_offices: unknown[];
  social_links: Record<string, string>;
}

interface Props {
  enrichmentRun: EnrichmentRun;
  candidaciesUrl: string;
  statusUrl: string;
  approveAllUrl: string;
  csrfToken: string;
}

// ─── Generation Progress ────────────────────────────────────────

function GenerationProgress({ run, statusUrl, csrfToken, onComplete, onListRefresh }: {
  run: EnrichmentRun;
  statusUrl: string;
  csrfToken: string;
  onComplete: (run: EnrichmentRun) => void;
  onListRefresh: () => void;
}) {
  const [status, setStatus] = useState(run);
  const intervalRef = useRef<number | null>(null);
  const lastGenCount = useRef(run.generated_count + run.skipped_count);
  const pollFailCount = useRef(0);

  useEffect(() => {
    if (status.status !== 'generating') return;
    pollFailCount.current = 0;
    intervalRef.current = window.setInterval(async () => {
      try {
        const res = await apiFetch(statusUrl, csrfToken);
        const data = await res.json();
        const updated = { ...status, ...data };
        setStatus(updated);
        pollFailCount.current = 0;

        // Refresh candidate list when new items complete
        const newCount = (data.generated_count || 0) + (data.skipped_count || 0);
        if (newCount > lastGenCount.current) {
          lastGenCount.current = newCount;
          onListRefresh();
        }

        if (data.status !== 'generating') {
          if (intervalRef.current) clearInterval(intervalRef.current);
          onComplete(updated);
        }
      } catch {
        if (++pollFailCount.current > 5) {
          if (intervalRef.current) clearInterval(intervalRef.current);
          onComplete(status);
        }
      }
    }, 2000);
    return () => { if (intervalRef.current) clearInterval(intervalRef.current); };
  }, [status.status]);

  const processed = (status.generated_count || 0) + (status.skipped_count || 0);
  const pct = status.total_count > 0 ? Math.round((processed / status.total_count) * 100) : 0;

  return (
    <div className="p-4 bg-amber-50 rounded-md mb-4">
      <div className="font-semibold mb-2" style={{ color: '#92400e' }}>Enriching candidates...</div>
      <div className="bg-gray-200 rounded h-2 mb-2">
        <div className="bg-amber-600 rounded h-2 transition-[width] duration-300" style={{ width: `${pct}%` }} />
      </div>
      <div className="text-[13px] text-gray-500">
        {processed} / {status.total_count} ({pct}%)
        {(status.generated_count || 0) > 0 && <span> · {status.generated_count} generated</span>}
        {(status.skipped_count || 0) > 0 && <span> · {status.skipped_count} skipped/failed</span>}
      </div>
    </div>
  );
}

// ─── Main Component ─────────────────────────────────────────────

function CandidateEnrichmentReviewer({
  enrichmentRun: initialRun,
  candidaciesUrl,
  statusUrl,
  approveAllUrl,
  csrfToken,
}: Props) {
  const [run, setRun] = useState<EnrichmentRun>(initialRun);
  const [candidates, setCandidates] = useState<CandidateSummary[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<CandidateDetail | null>(null);
  const [editBio, setEditBio] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // ─── Fetch candidate list ──────────────────────────────────

  const fetchList = useCallback(async () => {
    try {
      const res = await apiFetch(candidaciesUrl, csrfToken);
      const data = await res.json();
      setCandidates(data);
    } catch {
      // Non-critical: list refreshes on next user action or poll cycle
    }
  }, [candidaciesUrl, csrfToken]);

  useEffect(() => { fetchList(); }, [fetchList]);

  // ─── Fetch candidate detail ────────────────────────────────

  useEffect(() => {
    if (!selectedId) { setDetail(null); return; }
    setLoading(true);
    const detailUrl = candidaciesUrl.replace('.json', `/${selectedId}.json`);
    apiFetch(detailUrl, csrfToken)
      .then(r => r.json())
      .then(data => {
        setDetail(data);
        setEditBio(data.bio || '');
        setLoading(false);
      })
      .catch(() => { setLoading(false); setError('Failed to load candidate details.'); });
  }, [selectedId, candidaciesUrl, csrfToken]);

  // ─── Actions ───────────────────────────────────────────────

  const handleSave = async () => {
    if (!detail) return;
    setSaving(true);
    setError(null);
    const url = candidaciesUrl.replace('.json', `/${detail.id}.json`);
    try {
      await apiFetch(url, csrfToken, {
        method: 'PATCH',
        body: JSON.stringify({ bio: editBio }),
      });
      setDetail({ ...detail, bio: editBio });
      setCandidates(prev => prev.map(c =>
        c.id === detail.id ? { ...c } : c
      ));
    } catch {
      setError('Failed to save bio. Please try again.');
    }
    setSaving(false);
  };

  const handleApprove = async () => {
    if (!detail) return;
    setLoadingAction('approve');
    setError(null);

    try {
      // Save any edits first
      if (editBio !== (detail.bio || '')) {
        const updateUrl = candidaciesUrl.replace('.json', `/${detail.id}.json`);
        await apiFetch(updateUrl, csrfToken, {
          method: 'PATCH',
          body: JSON.stringify({ bio: editBio }),
        });
      }

      const url = candidaciesUrl.replace('.json', `/${detail.id}/approve.json`);
      await apiFetch(url, csrfToken, { method: 'POST' });

      // Post-confirmation update (server call above already succeeded; no revert needed)
      setDetail({ ...detail, bio_status: 'approved', bio: editBio });
      setCandidates(prev => prev.map(c =>
        c.id === detail.id ? { ...c, bio_status: 'approved' } : c
      ));
      setRun(prev => ({ ...prev, approved_count: (prev.approved_count || 0) + 1 }));

      // Advance to next unapproved
      const currentIdx = candidates.findIndex(c => c.id === detail.id);
      const next = candidates.find((c, i) => i > currentIdx && c.bio_status === 'generated');
      if (next) setSelectedId(next.id);
    } catch {
      setError('Failed to approve. Please try again.');
    }
    setLoadingAction(null);
  };

  const handleApproveAll = async () => {
    setLoadingAction('approveAll');
    setError(null);
    try {
      const res = await apiFetch(approveAllUrl, csrfToken, { method: 'POST' });
      const data = await res.json();

      setCandidates(prev => prev.map(c =>
        c.bio_status === 'generated' ? { ...c, bio_status: 'approved' } : c
      ));
      setRun(prev => ({ ...prev, approved_count: data.total_approved }));
      if (detail && detail.bio_status === 'generated') {
        setDetail({ ...detail, bio_status: 'approved' });
      }
    } catch {
      setError('Failed to approve all. Please try again.');
    }
    setLoadingAction(null);
  };

  // ─── Derived state ─────────────────────────────────────────

  const approvedCount = candidates.filter(c => c.bio_status === 'approved').length;
  const generatedCount = candidates.filter(c => c.bio_status === 'generated').length;
  const failedCount = candidates.filter(c => c.bio_status === 'failed').length;

  // ─── Render ────────────────────────────────────────────────

  return (
    <div style={{ display: 'flex', height: '100%', fontFamily: "'Source Sans 3', -apple-system, sans-serif" }}>
      {/* ── Sidebar ── */}
      <div style={{
        width: 280,
        borderRight: '1px solid #e5e7eb',
        display: 'flex',
        flexDirection: 'column',
        background: '#fafaf9',
      }}>
        {/* Stats bar */}
        <div style={{ padding: '12px 16px', borderBottom: '1px solid #e5e7eb', fontSize: 13 }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>{run.election_name}</div>
          <div style={{ color: '#6b7280' }}>
            {candidates.length} candidates
            {approvedCount > 0 && <span> · <span style={{ color: '#2563eb' }}>{approvedCount} approved</span></span>}
            {failedCount > 0 && <span> · <span style={{ color: '#dc2626' }}>{failedCount} failed</span></span>}
          </div>
        </div>

        {/* Candidate list */}
        <div style={{ flex: 1, overflowY: 'auto' }}>
          {candidates.map(c => (
            <div
              key={c.id}
              onClick={() => setSelectedId(c.id)}
              style={{
                padding: '8px 16px',
                cursor: 'pointer',
                background: selectedId === c.id ? '#fff' : 'transparent',
                borderLeft: selectedId === c.id ? '3px solid #2563eb' : '3px solid transparent',
                borderBottom: '1px solid #f3f4f6',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ color: statusColor(c.bio_status), fontSize: 14 }}>
                  {statusIcon(c.bio_status)}
                </span>
                <span style={{ fontSize: 13, fontWeight: 500 }}>{c.person_name}</span>
              </div>
              <div style={{ fontSize: 11, color: '#9ca3af', marginLeft: 20, marginTop: 1 }}>
                {c.race_name}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* ── Main Panel ── */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        {/* Top bar */}
        <div style={{
          padding: '12px 20px',
          borderBottom: '1px solid #e5e7eb',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}>
          <div style={{ fontSize: 14, fontWeight: 600 }}>
            {run.status === 'generating' ? 'Generating bios...' : 'Review Candidate Bios'}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            {generatedCount > 0 && (
              <button
                onClick={handleApproveAll}
                disabled={loadingAction === 'approveAll'}
                style={{
                  padding: '6px 16px',
                  fontSize: 13,
                  background: '#2563eb',
                  color: '#fff',
                  border: 'none',
                  borderRadius: 4,
                  cursor: loadingAction === 'approveAll' ? 'default' : 'pointer',
                  opacity: loadingAction === 'approveAll' ? 0.6 : 1,
                }}
              >
                {loadingAction === 'approveAll' ? 'Approving...' : `Approve All (${generatedCount})`}
              </button>
            )}
          </div>
        </div>

        {/* Progress bar during generation */}
        {run.status === 'generating' && (
          <div style={{ padding: '12px 20px 0' }}>
            <GenerationProgress
              run={run}
              statusUrl={statusUrl}
              csrfToken={csrfToken}
              onComplete={(updated) => { setRun(updated); fetchList(); }}
              onListRefresh={fetchList}
            />
          </div>
        )}

        {/* Error banner */}
        {error && (
          <div style={{
            margin: '12px 20px 0',
            padding: '8px 12px',
            background: '#fef2f2',
            border: '1px solid #fecaca',
            borderRadius: 4,
            color: '#dc2626',
            fontSize: 13,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}>
            <span>{error}</span>
            <button
              onClick={() => setError(null)}
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', fontSize: 16, padding: '0 4px' }}
            >
              ×
            </button>
          </div>
        )}

        {/* Detail area */}
        <div style={{ flex: 1, overflowY: 'auto', padding: 20 }}>
          {loading ? (
            <div style={{ color: '#9ca3af', padding: 20 }}>Loading...</div>
          ) : detail ? (
            <>
              {/* Header */}
              <div style={{ marginBottom: 16 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                  <h2 style={{ fontSize: 18, fontWeight: 600, margin: 0 }}>{detail.person_name}</h2>
                  <span style={{
                    fontSize: 11,
                    padding: '2px 8px',
                    borderRadius: 3,
                    background: detail.bio_status === 'approved' ? '#dbeafe' : detail.bio_status === 'failed' ? '#fee2e2' : '#f3f4f6',
                    color: detail.bio_status === 'approved' ? '#1e40af' : detail.bio_status === 'failed' ? '#dc2626' : '#6b7280',
                  }}>
                    {detail.bio_status}
                  </span>
                </div>
                <div style={{ fontSize: 13, color: '#6b7280' }}>{detail.race_name}</div>
              </div>

              {/* Bio textarea */}
              <div style={{ marginBottom: 16 }}>
                <label style={{ display: 'block', fontSize: 12, fontWeight: 500, color: '#6b7280', marginBottom: 4 }}>
                  Bio
                </label>
                <textarea
                  value={editBio}
                  onChange={e => setEditBio(e.target.value)}
                  rows={8}
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    fontSize: 14,
                    border: '1px solid #d1d5db',
                    borderRadius: 4,
                    background: '#fff',
                    fontFamily: "'Source Sans 3', -apple-system, sans-serif",
                    lineHeight: 1.6,
                    resize: 'vertical',
                  }}
                />
              </div>

              {/* Action buttons */}
              <div style={{ display: 'flex', gap: 8, marginBottom: 24 }}>
                {detail.bio_status !== 'approved' && detail.bio && (
                  <button
                    onClick={handleApprove}
                    disabled={!!loadingAction}
                    style={{
                      padding: '6px 16px',
                      fontSize: 13,
                      background: '#2563eb',
                      color: '#fff',
                      border: 'none',
                      borderRadius: 4,
                      cursor: 'pointer',
                      opacity: loadingAction === 'approve' ? 0.6 : 1,
                    }}
                  >
                    {loadingAction === 'approve' ? 'Approving...' : 'Approve'}
                  </button>
                )}
                {editBio !== (detail.bio || '') && (
                  <button
                    onClick={handleSave}
                    disabled={saving}
                    style={{
                      padding: '6px 16px',
                      fontSize: 13,
                      background: '#fff',
                      color: '#374151',
                      border: '1px solid #d1d5db',
                      borderRadius: 4,
                      cursor: 'pointer',
                      opacity: saving ? 0.6 : 1,
                    }}
                  >
                    {saving ? 'Saving...' : 'Save Edit'}
                  </button>
                )}
                {detail.bio_status === 'approved' && (
                  <span style={{ fontSize: 13, color: '#2563eb', fontWeight: 500, padding: '6px 0' }}>
                    Approved
                  </span>
                )}
              </div>

              {/* Source data */}
              <SourceData detail={detail} />
            </>
          ) : (
            <div style={{ color: '#9ca3af', padding: 20, textAlign: 'center', marginTop: 40 }}>
              Select a candidate from the sidebar to review their bio
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Source Data Panel ───────────────────────────────────────────

function SourceData({ detail }: { detail: CandidateDetail }) {
  const [open, setOpen] = useState(false);

  const hasData = detail.ballotpedia_url || detail.campaign_website ||
    (detail.education && detail.education.length > 0) ||
    (detail.previous_offices && detail.previous_offices.length > 0) ||
    (detail.vote_smart_data && Object.keys(detail.vote_smart_data).length > 0);

  if (!hasData) return null;

  return (
    <div style={{ borderTop: '1px solid #e5e7eb', paddingTop: 12 }}>
      <button
        onClick={() => setOpen(!open)}
        style={{
          background: 'none',
          border: 'none',
          cursor: 'pointer',
          fontSize: 13,
          fontWeight: 500,
          color: '#6b7280',
          padding: 0,
        }}
      >
        {open ? '▾' : '▸'} Source Data
      </button>
      {open && (
        <div style={{ marginTop: 8, fontSize: 13, color: '#374151' }}>
          {detail.ballotpedia_url && (
            <div style={{ marginBottom: 6 }}>
              <span style={{ color: '#6b7280' }}>Ballotpedia:</span>{' '}
              <a href={detail.ballotpedia_url} target="_blank" rel="noopener noreferrer" style={{ color: '#2563eb' }}>
                {detail.ballotpedia_url}
              </a>
            </div>
          )}
          {detail.campaign_website && (
            <div style={{ marginBottom: 6 }}>
              <span style={{ color: '#6b7280' }}>Campaign:</span>{' '}
              <a href={detail.campaign_website} target="_blank" rel="noopener noreferrer" style={{ color: '#2563eb' }}>
                {detail.campaign_website}
              </a>
            </div>
          )}
          {detail.education && detail.education.length > 0 && (
            <div style={{ marginBottom: 6 }}>
              <span style={{ color: '#6b7280' }}>Education:</span>{' '}
              {JSON.stringify(detail.education)}
            </div>
          )}
          {detail.previous_offices && detail.previous_offices.length > 0 && (
            <div style={{ marginBottom: 6 }}>
              <span style={{ color: '#6b7280' }}>Previous offices:</span>{' '}
              {JSON.stringify(detail.previous_offices)}
            </div>
          )}
          {detail.vote_smart_data && Object.keys(detail.vote_smart_data).length > 0 && (
            <details style={{ marginTop: 6 }}>
              <summary style={{ cursor: 'pointer', color: '#6b7280' }}>Vote Smart data</summary>
              <pre style={{ fontSize: 11, background: '#f9fafb', padding: 8, borderRadius: 4, overflow: 'auto', maxHeight: 300 }}>
                {JSON.stringify(detail.vote_smart_data, null, 2)}
              </pre>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Mount ──────────────────────────────────────────────────────

function mountCandidateEnrichmentReviewer(containerId: string) {
  const el = document.getElementById(containerId);
  if (!el) return;

  const props: Props = {
    enrichmentRun: JSON.parse(el.dataset.enrichmentRun || '{}'),
    candidaciesUrl: el.dataset.candidaciesUrl || '',
    statusUrl: el.dataset.statusUrl || '',
    approveAllUrl: el.dataset.approveAllUrl || '',
    csrfToken: el.dataset.csrfToken || '',
  };

  mountReactComponent(el, <CandidateEnrichmentReviewer {...props} />, 'CandidateEnrichmentReviewer');
}

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('[data-react-component="CandidateEnrichmentReviewer"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountCandidateEnrichmentReviewer(el.id);
    }
  });
});

document.addEventListener('turbo:load', () => {
  document.querySelectorAll('[data-react-component="CandidateEnrichmentReviewer"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountCandidateEnrichmentReviewer(el.id);
    }
  });
});

export { CandidateEnrichmentReviewer, mountCandidateEnrichmentReviewer };
export type { Props as CandidateEnrichmentReviewerProps, EnrichmentRun, CandidateSummary, CandidateDetail };
