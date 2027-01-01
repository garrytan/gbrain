import React, { useState, useEffect, useRef } from 'react';
import { api } from '../api';

interface LogEntry {
  id: number;
  token_name: string;
  agent_name: string;
  operation: string;
  latency_ms: number;
  status: string;
  params: Record<string, unknown> | null;
  error_message: string | null;
  created_at: string;
  client_address?: string | null;
  client_app?: string | null;
}

interface RequestLogData {
  rows: LogEntry[];
  total: number;
  page: number;
  pages: number;
  retention_days?: number | null;
  pruned_before?: string | null;
}

const EMPTY_DATA: RequestLogData = { rows: [], total: 0, page: 1, pages: 1 };

export function RequestLogPage() {
  const [data, setData] = useState<RequestLogData>(EMPTY_DATA);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [agentFilter, setAgentFilter] = useState('all');
  const [knownAgents, setKnownAgents] = useState<Map<string, string>>(() => new Map());
  const [expandedRow, setExpandedRow] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<{ key: string; message: string } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const requestSeqRef = useRef(0);

  const currentKey = `${page}:${agentFilter}`;

  useEffect(() => {
    const seq = ++requestSeqRef.current;
    const controller = new AbortController();
    const qs = agentFilter !== 'all' ? `&agent=${encodeURIComponent(agentFilter)}` : '';

    setLoadError(null);
    setExpandedRow(null);

    api.requests(page, qs, { signal: controller.signal })
      .then((next: RequestLogData) => {
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        setData(next);
        setLoadedKey(currentKey);
        setKnownAgents(prev => {
          let changed = false;
          const merged = new Map(prev);
          for (const row of next.rows) {
            if (!row.token_name) continue;
            const label = row.agent_name || row.token_name;
            if (merged.get(row.token_name) !== label) {
              merged.set(row.token_name, label);
              changed = true;
            }
          }
          return changed ? merged : prev;
        });
      })
      .catch((cause: unknown) => {
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        const message = cause instanceof Error && cause.message ? cause.message : 'Failed to load request log.';
        setLoadError({ key: currentKey, message });
      });

    return () => {
      controller.abort();
    };
  }, [page, agentFilter, retryNonce, currentKey]);

  const timeAgo = (ts: string) => {
    const diff = Date.now() - new Date(ts).getTime();
    if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
    if (diff < 3600000) return `${Math.floor(diff / 60000)} min ago`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
    return new Date(ts).toLocaleDateString();
  };

  const formatParams = (params: Record<string, unknown> | null) => {
    if (!params) return null;
    const { query, slug, partial, limit, ...rest } = params as any;
    const parts: string[] = [];
    if (query) parts.push(`"${query}"`);
    if (slug) parts.push(slug);
    if (partial) parts.push(`~${partial}`);
    if (limit) parts.push(`limit=${limit}`);
    if (Object.keys(rest).length > 0) parts.push(`+${Object.keys(rest).length} params`);
    return parts.join(' ');
  };

  const agentOptions = new Map(knownAgents);
  if (agentFilter !== 'all' && !agentOptions.has(agentFilter)) {
    agentOptions.set(agentFilter, agentFilter);
  }

  const hasCurrentData = loadedKey === currentKey;
  const activeError = loadError?.key === currentKey ? loadError.message : null;

  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 }}>
        <h1 className="page-title" style={{ marginBottom: 0 }}>Request Log</h1>
        <select value={agentFilter} onChange={e => { setAgentFilter(e.target.value); setPage(1); }}
          style={{ background: 'var(--bg-secondary)', color: 'var(--text-primary)', border: '1px solid var(--border)', borderRadius: 6, padding: '4px 8px', fontSize: 13 }}>
          <option value="all">All agents</option>
          {[...agentOptions.entries()].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </div>

      {activeError ? (
        <div role="alert" style={{ padding: 24, border: '1px solid var(--error, #ff6b6b)', borderRadius: 8, background: 'var(--bg-secondary)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16 }}>
          <span style={{ color: 'var(--error, #ff6b6b)' }}>Could not load request log: {activeError}</span>
          <button type="button" className="btn btn-secondary" onClick={() => setRetryNonce(n => n + 1)}>Retry</button>
        </div>
      ) : !hasCurrentData ? (
        <div role="status" style={{ textAlign: 'center', padding: 48, color: 'var(--text-muted)' }}>
          Loading requests…
        </div>
      ) : data.rows.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 48, color: 'var(--text-muted)' }}>
          No requests yet.
        </div>
      ) : (
        <>
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Agent</th>
                <th>Operation</th>
                <th>Params</th>
                <th>Latency</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map(r => (
                <React.Fragment key={r.id}>
                  <tr onClick={() => setExpandedRow(expandedRow === r.id ? null : r.id)}
                      style={{ cursor: 'pointer' }}>
                    <td style={{ color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>{timeAgo(r.created_at)}</td>
                    <td>
                      <a style={{ color: 'var(--text-link, #88aaff)', cursor: 'pointer', textDecoration: 'none', fontWeight: 500 }}
                         onClick={(e) => { e.stopPropagation(); setAgentFilter(r.token_name); setPage(1); }}>
                        {r.agent_name || r.token_name}
                      </a>
                    </td>
                    <td className="mono">{r.operation}</td>
                    <td style={{ color: 'var(--text-secondary)', fontSize: 12, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {formatParams(r.params)}
                    </td>
                    <td className="mono">{r.latency_ms}ms</td>
                    <td><span className={`badge badge-${r.status}`}>{r.status}</span></td>
                  </tr>
                  {expandedRow === r.id && (
                    <tr>
                      <td colSpan={6} style={{ background: 'var(--bg-secondary, #0f0f1a)', padding: 16 }}>
                        <div style={{ display: 'grid', gridTemplateColumns: '100px 1fr', gap: '6px 12px', fontSize: 13 }}>
                          <span style={{ color: 'var(--text-muted)' }}>Time</span>
                          <span>{new Date(r.created_at).toLocaleString()}</span>
                          <span style={{ color: 'var(--text-muted)' }}>Agent</span>
                          <span className="mono">{r.token_name}</span>
                          <span style={{ color: 'var(--text-muted)' }}>Operation</span>
                          <span className="mono">{r.operation}</span>
                          <span style={{ color: 'var(--text-muted)' }}>Latency</span>
                          <span>{r.latency_ms}ms</span>
                          <span style={{ color: 'var(--text-muted)' }}>From</span>
                          <span className="mono">{r.client_address ?? 'not recorded'}{r.client_app ? ` · ${r.client_app}` : ''}</span>
                          {r.params && (
                            <>
                              <span style={{ color: 'var(--text-muted)' }}>Params</span>
                              <pre className="mono" style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 12 }}>
                                {JSON.stringify(r.params, null, 2)}
                              </pre>
                            </>
                          )}
                          {r.error_message && (
                            <>
                              <span style={{ color: 'var(--error, #ff6b6b)' }}>Error</span>
                              <span style={{ color: 'var(--error, #ff6b6b)' }}>{r.error_message}</span>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>

          <div className="pagination">
            <span>
              Page {data.page} of {data.pages} ({data.total} total{data.retention_days ? `, details kept for ${data.retention_days} days` : ''})
              {data.pruned_before ? ` · older requests were pruned before ${new Date(data.pruned_before).toLocaleDateString()}` : ''}
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button disabled={data.page <= 1} onClick={() => setPage(p => p - 1)}>Previous</button>
              <button disabled={data.page >= data.pages} onClick={() => setPage(p => p + 1)}>Next</button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
