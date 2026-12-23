import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { Dialog } from '../components/Dialog';
import { keyLinkName, savedKeyId, savedKeyName, sharesSignInName } from '../lib/saved-keys';

interface SavedKey {
  credential_id: string; provider: string; account: string; kind: string; store: string; label: string | null;
  connected_at: string | null; grant_generation: number; status: string; scopes: string[]; mutating: boolean; offline_capable: boolean;
}
interface Provider { provider: string; display_name: string; saved_key: string; saved_key_note: string | null; saved_key_used: boolean }
interface KeyList { connections: SavedKey[]; providers: Provider[]; can_show_keys: boolean; keys_encrypted: boolean | null; csrf_token: string }

const KNOWN: ReadonlyArray<[string, string]> = [['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['gemini', 'Gemini'], ['voyage', 'Voyage'], ['exa', 'Exa'], ['github', 'GitHub']];
const SHOWN_SECONDS = 30;
const message = (cause: unknown, fallback: string) => cause instanceof Error && cause.message ? cause.message : fallback;
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '—';

export function KeysPage() {
  const [list, setList] = useState<KeyList>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [adding, setAdding] = useState<string | null>(() => keyLinkName(window.location.hash));
  const [replacing, setReplacing] = useState<SavedKey>();
  const [removing, setRemoving] = useState<SavedKey>();
  const [busy, setBusy] = useState('');
  const request = useRef(0);

  const load = async () => {
    const mine = ++request.current;
    try {
      const next = await api.savedKeys() as KeyList;
      if (mine === request.current) { setList(next); setError(''); }
    } catch (cause) { if (mine === request.current) setError(message(cause, 'The saved keys are unavailable.')); }
  };
  useEffect(() => {
    void load();
    const onHash = () => { const name = keyLinkName(window.location.hash); if (name !== null) setAdding(name); };
    window.addEventListener('hashchange', onHash);
    return () => { request.current++; window.removeEventListener('hashchange', onHash); };
  }, []);

  const closeForm = () => {
    setAdding(null); setReplacing(undefined);
    if (keyLinkName(window.location.hash) !== null) window.history.replaceState(null, '', '#keys');
  };
  const act = async (id: string, run: () => Promise<{ notice?: string | null }>, done: string) => {
    setBusy(id); setError('');
    let failed = '';
    try { const result = await run(); setNotice(`${done}${result.notice ? ` ${result.notice}` : ''}`); }
    catch (cause) { setNotice(''); failed = message(cause, 'That did not work.'); }
    await load(); setBusy('');
    if (failed) setError(failed);
  };

  const keys = (list?.connections ?? []).filter(key => key.store === 'vault' && (key.kind === 'api_key' || key.kind === 'bearer'));
  const providerOf = (key: SavedKey) => key.account === 'default' ? list?.providers.find(row => row.provider === key.provider) : undefined;

  return <>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
      <h1 className="page-title" style={{ margin: 0 }}>Keys</h1>
      <button type="button" className="btn btn-primary" disabled={!list} onClick={() => { setNotice(''); setAdding(''); }}>Save a key</button>
    </div>
    <p className="grant-help" style={{ fontSize: 13, marginBottom: 20 }}>Save API keys and passwords here instead of pasting them into a chat. They are kept on the computer that runs GBrain.</p>
    {error && <p role="alert" style={{ color: 'var(--error)', marginBottom: 16 }}>{error} <button type="button" className="btn btn-secondary" onClick={() => void load()}>Try again</button></p>}
    {notice && <p role="status" style={{ marginBottom: 16 }}>{notice}</p>}
    {!list && !error && <p role="status">Loading saved keys…</p>}
    {list?.keys_encrypted === false && <p style={{ color: 'var(--text-secondary)', marginBottom: 16 }}>These keys are kept as plain text on that computer until you confirm a recovery key. Then GBrain encrypts them. Ask your agent to set up encrypted credentials for GBrain, or <a href="https://github.com/garrytan/gbrain/blob/master/docs/guides/credential-vault.md#encryption" target="_blank" rel="noreferrer">follow the steps</a>.</p>}
    {list && !list.can_show_keys && <p style={{ color: 'var(--text-secondary)', marginBottom: 16 }}>You can save keys here, but not look at them, because this address is public. Open this page over your private network to see a key.</p>}
    {list && keys.length === 0 && <p>No saved keys yet.</p>}
    {keys.length > 0 && <div style={{ overflowX: 'auto' }}><table className="keys-table">
      <thead><tr><th>Name</th><th>Saved</th><th>GBrain uses it</th><th>Key</th><th><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>{keys.map(key => {
        const provider = providerOf(key);
        const name = savedKeyName(key.credential_id, provider?.display_name);
        const on = provider?.saved_key === 'on';
        const switchable = provider?.saved_key_used === true && (on || provider.saved_key === 'off'); // expired or unreadable here says nothing about the switch
        return <tr key={key.credential_id}>
          <td><strong>{name}</strong>{key.label && <div style={{ color: 'var(--text-secondary)' }}>{key.label}</div>}<div style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-muted)' }}>{key.credential_id}</div></td>
          <td>{day(key.connected_at)}{key.status === 'expired' && <div><span className="badge badge-error">Expired</span></div>}</td>
          <td data-label="GBrain uses it">{switchable
            ? <button type="button" role="switch" aria-checked={on} aria-label={`GBrain uses ${name}`} className="btn btn-secondary" disabled={busy !== ''}
              onClick={() => void act(key.credential_id, () => api.useSavedKey(key.credential_id, !on, key.grant_generation, list!.csrf_token), on ? `GBrain stopped using ${name}. The key is still saved.` : `GBrain may use ${name}.`)}>{on ? 'On' : 'Off'}</button>
            : <span style={{ color: 'var(--text-secondary)' }}>{provider?.saved_key_used ? 'Not in use' : 'Only kept for you'}</span>}
            {provider?.saved_key_used && provider.saved_key_note && <div className="grant-help" style={{ margin: '4px 0 0', maxWidth: 320 }}>{provider.saved_key_note}</div>}</td>
          {sharesSignInName(key.credential_id) ? <td colSpan={2} style={{ color: 'var(--text-secondary)' }}>This name belongs to a sign-in of its own, so this key can only be changed with <code>gbrain creds</code> on the computer that runs GBrain.</td> : <><td><ShownKey key={`${key.credential_id}:${key.grant_generation}`} id={key.credential_id} name={name} allowed={list!.can_show_keys} csrf={list!.csrf_token} /></td>
          <td style={{ whiteSpace: 'nowrap' }}>
            <button type="button" className="btn btn-secondary" disabled={busy !== ''} aria-label={`Replace ${name}`} onClick={() => { setNotice(''); setReplacing(key); }}>Replace</button>{' '}
            <button type="button" className="btn btn-danger" disabled={busy !== ''} aria-label={`Remove ${name}`} onClick={() => { setNotice(''); setRemoving(key); }}>Remove</button>
          </td></>}
        </tr>;
      })}</tbody>
    </table></div>}
    {list && (adding !== null || replacing) && <SaveKey key={replacing?.credential_id ?? `new:${adding}`} suggested={adding ?? ''} replacing={replacing} existing={list.connections} csrf={list.csrf_token} onClose={closeForm}
      onSaved={text => { closeForm(); setNotice(text); void load(); }} />}
    {removing && list && <Dialog title="Remove this key?" titleId="remove-key-title" onClose={() => setRemoving(undefined)}>
      <p style={{ marginBottom: 16 }}><strong>{savedKeyName(removing.credential_id, providerOf(removing)?.display_name)}</strong> will be gone for good. GBrain keeps no copy. The key also keeps working at its provider until you cancel it there.</p>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button type="button" className="btn btn-secondary" data-autofocus onClick={() => setRemoving(undefined)}>Keep it</button>
        <button type="button" className="btn btn-danger" onClick={() => { const key = removing; setRemoving(undefined); void act(key.credential_id, () => api.removeSavedKey(key.credential_id, key.grant_generation, list.csrf_token), 'The key is removed.'); }}>Remove for good</button>
      </div>
    </Dialog>}
  </>;
}

/** The key is only ever in this component's state, and leaves it after 30 seconds or when the page is left. */
function ShownKey({ id, name, allowed, csrf }: { id: string; name: string; allowed: boolean; csrf: string }) {
  const [secret, setSecret] = useState<string>();
  const [left, setLeft] = useState(0);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(false);
  const active = useRef(true);
  const hide = () => { setSecret(undefined); setLeft(0); setCopied(false); };
  useEffect(() => {
    active.current = true;
    const onHidden = () => { if (document.hidden) hide(); };
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', hide);
    return () => { active.current = false; document.removeEventListener('visibilitychange', onHidden); window.removeEventListener('pagehide', hide); };
  }, []);
  useEffect(() => {
    if (secret === undefined) return;
    const until = Date.now() + SHOWN_SECONDS * 1000;
    const tick = setInterval(() => { const next = Math.ceil((until - Date.now()) / 1000); if (next <= 0) hide(); else setLeft(next); }, 250);
    return () => clearInterval(tick);
  }, [secret]);
  // In a hidden tab the timer above can stand still, so leaving the tab hides the key at once.
  const show = async () => {
    setLoading(true); setError('');
    try {
      const shown = await api.showSavedKey(id, csrf) as { secret: string };
      if (active.current && !document.hidden) { setLeft(SHOWN_SECONDS); setSecret(shown.secret); }
    } catch (cause) { if (active.current) setError(message(cause, 'The key could not be shown.')); }
    finally { if (active.current) setLoading(false); }
  };
  const copy = async () => { // browsers give no clipboard to a plain http address other than this computer
    try { await navigator.clipboard.writeText(secret!); setCopied(true); } catch { setError('Select the key above and copy it yourself.'); }
  };
  if (secret !== undefined) return <div>
    <code style={{ fontFamily: 'var(--font-mono)', fontSize: 13, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{secret}</code>
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
      <button type="button" className="btn btn-secondary" aria-label={`Copy ${name}`} onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</button>
      <button type="button" className="btn btn-secondary" aria-label={`Hide ${name}`} onClick={hide}>Hide</button>
      <span style={{ color: 'var(--text-secondary)' }}>Hides in {left}s</span>
    </div>
    {error && <p role="alert" className="grant-help">{error}</p>}
  </div>;
  return <>
    <button type="button" className="btn btn-secondary" aria-label={`Show ${name}`} disabled={!allowed || loading} onClick={() => void show()}>{loading ? 'Opening…' : 'Show'}</button>
    {error && <p role="alert" className="grant-help" style={{ maxWidth: 280 }}>{error}</p>}
  </>;
}

function SaveKey({ suggested, replacing, existing, csrf, onClose, onSaved }: { suggested: string; replacing?: SavedKey; existing: SavedKey[]; csrf: string; onClose: () => void; onSaved: (text: string) => void }) {
  const known = KNOWN.some(([slug]) => slug === suggested);
  const [kind, setKind] = useState(known ? suggested : suggested ? 'other' : 'openai');
  const [name, setName] = useState(known ? '' : suggested);
  const [label, setLabel] = useState(replacing?.label ?? '');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const id = replacing?.credential_id ?? savedKeyId(kind === 'other' ? name : kind);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!id) { setError('Use a name that starts with a letter, with letters, digits and dashes. Names of chat apps and Google are taken by their own sign-ins.'); return; }
    if (!replacing && existing.some(key => key.credential_id === id)) { setError('A key with this name is already saved. Close this and choose Replace beside it, or use another name.'); return; }
    setSaving(true); setError('');
    try {
      const result = await api.saveKey(id, { secret, save_mode: 'save_unverified', expected_generation: replacing ? replacing.grant_generation : null, ...(replacing ? { kind: replacing.kind, ...(replacing.scopes.length ? { scopes: replacing.scopes } : {}), mutating: replacing.mutating, offline_capable: replacing.offline_capable } : {}), ...(label.trim() ? { label: label.trim() } : {}) }, csrf) as { notice: string | null };
      setSecret('');
      onSaved(`Saved as ${id}.${result.notice ? ` ${result.notice}` : ''}`);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 409
        ? 'This key was saved or changed somewhere else in the meantime. Nothing was changed. Close this and look at the list again.'
        : message(cause, 'The key was not saved.'));
      setSaving(false);
    }
  };
  return <Dialog title={replacing ? `Replace ${replacing.credential_id}` : 'Save a key'} titleId="save-key-title" onClose={onClose} busy={saving}>
    <form onSubmit={submit} autoComplete="off">
      {replacing
        ? <p style={{ marginBottom: 16 }}>The key that is saved now will be gone for good. GBrain keeps no copy.</p>
        : <>
          <label htmlFor="key-kind">What is it for?</label>
          <select id="key-kind" value={kind} disabled={saving} onChange={event => setKind(event.target.value)} style={{ marginBottom: 16 }}>
            {KNOWN.map(([slug, title]) => <option key={slug} value={slug}>{title}</option>)}
            <option value="other">Something else</option>
          </select>
          {kind === 'other' && <><label htmlFor="key-name">Name</label>
            <input id="key-name" value={name} disabled={saving} maxLength={48} placeholder="router" onChange={event => setName(event.target.value)} style={{ marginBottom: 16 }} /></>}
        </>}
      <label htmlFor="key-secret">Key or password</label>
      <input id="key-secret" type="password" data-autofocus autoComplete="new-password" spellCheck={false} value={secret} disabled={saving} onChange={event => setSecret(event.target.value)} style={{ marginBottom: 16 }} />
      <label htmlFor="key-label">Note (optional)</label>
      <input id="key-label" value={label} disabled={saving} maxLength={128} placeholder="Which account or project it belongs to" onChange={event => setLabel(event.target.value)} />
      <p className="grant-help">Don’t put the key in the note. The note is shown in the list.</p>
      {error && <p role="alert" style={{ color: 'var(--error)', marginBottom: 12 }}>{error}</p>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button type="button" className="btn btn-secondary" disabled={saving} onClick={onClose}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={saving || !secret.trim()}>{saving ? 'Saving…' : replacing ? 'Replace key' : 'Save key'}</button>
      </div>
    </form>
  </Dialog>;
}
