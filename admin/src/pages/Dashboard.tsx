import React, { useState, useEffect, useRef } from 'react';
import { api } from '../api';
import { startVisibilityPoll } from '../lib/visibility-poll';

interface FeedEvent {
  agent: string;
  operation: string;
  scopes: string;
  latency_ms: number;
  status: string;
  timestamp: string;
}

export function DashboardPage() {
  const [stats, setStats] = useState({ connected_agents: 0, requests_today: 0, active_tokens: 0 });
  const [health, setHealth] = useState({ expiring_soon: 0, error_rate: '0%' });
  const [statsError, setStatsError] = useState<string | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [events, setEvents] = useState<FeedEvent[]>([]);
  const [sseStatus, setSseStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const eventSourceRef = useRef<EventSource | null>(null);
  const statsSeqRef = useRef(0);
  const healthSeqRef = useRef(0);
  const refreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let alive = true;
    let statsInFlight = false;
    let healthInFlight = false;
    const unmountController = typeof AbortController === 'function' ? new AbortController() : null;
    const reqOpts = unmountController ? { signal: unmountController.signal } : undefined;
    const refresh = () => {
      if (!statsInFlight) {
        statsInFlight = true;
        const statsSeq = ++statsSeqRef.current;
        api.stats(reqOpts)
          .then(next => {
            statsInFlight = false;
            if (!alive || statsSeq !== statsSeqRef.current || unmountController?.signal.aborted) return;
            setStats(next);
            setStatsError(null);
          })
          .catch((cause: unknown) => {
            statsInFlight = false;
            if (!alive || statsSeq !== statsSeqRef.current || unmountController?.signal.aborted) return;
            setStatsError(cause instanceof Error && cause.message ? cause.message : 'Failed to load dashboard stats.');
          });
      }
      if (!healthInFlight) {
        healthInFlight = true;
        const healthSeq = ++healthSeqRef.current;
        api.health(reqOpts)
          .then(next => {
            healthInFlight = false;
            if (!alive || healthSeq !== healthSeqRef.current || unmountController?.signal.aborted) return;
            setHealth(next);
            setHealthError(null);
          })
          .catch((cause: unknown) => {
            healthInFlight = false;
            if (!alive || healthSeq !== healthSeqRef.current || unmountController?.signal.aborted) return;
            setHealthError(cause instanceof Error && cause.message ? cause.message : 'Failed to load token health.');
          });
      }
    };
    refreshRef.current = refresh;
    refresh();

    const es = new EventSource('/admin/events', { withCredentials: true });
    eventSourceRef.current = es;
    es.onopen = () => setSseStatus('connected');
    es.onmessage = (e) => {
      try {
        const event = JSON.parse(e.data) as FeedEvent;
        setEvents(prev => [event, ...prev].slice(0, 50));
      } catch {}
    };
    // #8913: EventSource retries on its own while readyState is CONNECTING; closing it here would end that retry for good.
    es.onerror = () => setSseStatus(es.readyState === EventSource.CLOSED ? 'disconnected' : 'connecting');

    // #5061: both calls are full-table aggregates on Postgres; a background tab stops polling.
    const stopPoll = startVisibilityPoll(refresh, 30000, document);

    return () => { alive = false; unmountController?.abort(); refreshRef.current = null; es.close(); stopPoll(); };
  }, []);

  const timeAgo = (ts: string) => {
    const diff = Date.now() - new Date(ts).getTime();
    if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
    if (diff < 3600000) return `${Math.floor(diff / 60000)} min ago`;
    return `${Math.floor(diff / 3600000)}h ago`;
  };

  const loadErrors = [
    statsError ? `Stats: ${statsError}` : null,
    healthError ? `Token health: ${healthError}` : null,
  ].filter(Boolean);

  return (
    <>
      <h1 className="page-title">Dashboard</h1>

      {loadErrors.length > 0 && (
        <div role="alert" style={{ marginBottom: 16, padding: '12px 16px', border: '1px solid var(--error, #ff6b6b)', borderRadius: 8, background: 'var(--bg-secondary)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <span style={{ color: 'var(--error, #ff6b6b)' }}>Could not refresh dashboard metrics ({loadErrors.join('; ')}).</span>
          <button type="button" className="btn btn-secondary" onClick={() => refreshRef.current?.()}>Retry</button>
        </div>
      )}

      <div style={{ display: 'flex', gap: 24 }}>
        <div style={{ flex: 1 }}>
          <div className="metrics">
            <div className="metric">
              <div className="metric-value">{stats.connected_agents}</div>
              <div className="metric-label">Connected Agents</div>
            </div>
            <div className="metric">
              <div className="metric-value">{stats.requests_today}</div>
              <div className="metric-label">Requests Today</div>
            </div>
            <div className="metric">
              <div className="metric-value">{stats.active_tokens}</div>
              <div className="metric-label">Active Tokens</div>
            </div>
          </div>

          <h2 className="section-title">
            Live Activity
            <span style={{ marginLeft: 8, fontSize: 10, color: sseStatus === 'connected' ? 'var(--success)' : sseStatus === 'connecting' ? 'var(--warning)' : 'var(--error)' }}>
              {sseStatus === 'connected' ? '● connected' : sseStatus === 'connecting' ? '● connecting...' : '● disconnected'}
            </span>
          </h2>

          <div className="feed">
            {events.length === 0 ? (
              <div className="feed-empty">
                {sseStatus === 'connected' ? 'No requests yet. Agents will appear when they connect.' : 'Connecting...'}
              </div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th>Operation</th>
                    <th>Scopes</th>
                    <th>Latency</th>
                    <th>Status</th>
                    <th>Time</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((e, i) => (
                    <tr key={i}>
                      <td className="mono">{e.agent}</td>
                      <td className="mono">{e.operation}</td>
                      <td>{e.scopes.split(',').map(s => (
                        <span key={s} className={`badge badge-${s.trim()}`} style={{ marginRight: 4 }}>{s.trim()}</span>
                      ))}</td>
                      <td className="mono">{e.latency_ms} ms</td>
                      <td><span className={`badge badge-${e.status}`}>{e.status}</span></td>
                      <td style={{ color: 'var(--text-secondary)' }}>{timeAgo(e.timestamp)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        <div style={{ width: 220 }}>
          <h2 className="section-title">Token Health</h2>
          <div className="health-panel">
            <div className="health-row">
              <span style={{ color: 'var(--warning)' }}>Expiring Soon</span>
              <span className="mono">{health.expiring_soon}</span>
            </div>
            <div className="health-row">
              <span style={{ color: 'var(--error)' }}>Error Rate</span>
              <span className="mono">{health.error_rate}</span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
