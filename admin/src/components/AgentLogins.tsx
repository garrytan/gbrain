import { useEffect, useState } from 'react';
import { api } from '../api';

interface AgentLogin { id: string; name: string; auth_type: 'oauth' | 'api_key'; scope: string; created_at: string; last_used_at: string | null; status: 'active' | 'revoked' }

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

/** The logins agents use to reach this GBrain, for an owner who looks for them among the saved keys. Changes stay on the Agents page. */
export function AgentLogins() {
  const [logins, setLogins] = useState<AgentLogin[]>();
  const [failed, setFailed] = useState(false);
  const load = async (isCurrent: () => boolean) => {
    try {
      const rows = await api.agents() as AgentLogin[];
      if (isCurrent()) { setLogins(rows.filter(row => row.status === 'active')); setFailed(false); }
    } catch { if (isCurrent()) setFailed(true); }
  };
  useEffect(() => { let current = true; void load(() => current); return () => { current = false; }; }, []);

  return <section aria-labelledby="agent-logins-title" style={{ marginTop: 40 }}>
    <h2 id="agent-logins-title" style={{ fontSize: 18, marginBottom: 8 }}>Agent logins</h2>
    <p className="grant-help" style={{ fontSize: 13, marginBottom: 16 }}>These are the logins your agents use to reach this GBrain. A login’s key can’t be shown here, because GBrain keeps only a fingerprint of it. To add, change or revoke one, open <a href="#agents" style={{ color: 'var(--accent)' }}>Agents</a>.</p>
    {failed && <p role="alert" style={{ color: 'var(--error)' }}>The agent logins could not be loaded. <button type="button" className="btn btn-secondary" onClick={() => void load(() => true)}>Load them again</button></p>}
    {logins?.length === 0 && <p>No agent has a login yet.</p>}
    {logins && logins.length > 0 && <div style={{ overflowX: 'auto' }}><table className="keys-table" aria-labelledby="agent-logins-title">
      <thead><tr><th>Name</th><th>Created</th><th>Last used</th><th>Sign-in</th><th>Scope</th></tr></thead>
      <tbody>{logins.map(login => <tr key={`${login.auth_type}:${login.id}`}>
        <td><strong>{login.name}</strong></td>
        <td data-label="Created">{day(login.created_at)}</td>
        <td data-label="Last used">{login.last_used_at ? day(login.last_used_at) : 'Never'}</td>
        <td data-label="Sign-in">{login.auth_type === 'oauth' ? 'OAuth' : 'API key'}</td>
        <td data-label="Scope">{(login.scope || '').split(' ').filter(Boolean).map(scope => <span key={scope} className={`badge badge-${scope}`} style={{ marginRight: 4 }}>{scope}</span>)}</td>
      </tr>)}</tbody>
    </table></div>}
  </section>;
}
