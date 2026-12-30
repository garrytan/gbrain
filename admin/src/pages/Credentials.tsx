import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError } from '../api';
import { AgentLogins } from '../components/AgentLogins';
import { copyText, useBriefly } from '../components/Briefly';
import { Dialog } from '../components/Dialog';
import { Encryption } from '../components/Encryption';
import { KeyFiles, type KeyFileList } from '../components/KeyFiles';
import { Payments } from '../components/Payments';
import { addLinkName, isLogin, newId, savedName, sharesSignInName, websiteLink, websiteName } from '../lib/saved-keys';

interface Saved {
  credential_id: string; provider: string; account: string; kind: string; store: string; label: string | null;
  title: string | null; url: string | null; username: string | null; saved_as: string | null;
  connected_at: string | null; expires_at: string | null; grant_generation: number; status: string; scopes: string[]; mutating: boolean; offline_capable: boolean;
}
interface Provider {
  provider: string; display_name: string; saved_key: string; saved_key_note: string | null; saved_key_used: boolean;
  key_in_use: string; saved_key_can_go_first: boolean; saved_key_first: boolean; fallback_key: string; fallback_env_var_name: string | null;
}
interface SavedList { connections: Saved[]; providers: Provider[]; can_show_keys: boolean; csrf_token: string }

const message = (cause: unknown, fallback: string) => cause instanceof Error && cause.message ? cause.message : fallback;
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '—';
/** A key typed here replaces the server's own from the next call, so GBrain asks the provider about it before it saves. */
const goesFirst = (provider: Provider) => provider.saved_key_can_go_first && (provider.key_in_use === 'environment' || provider.key_in_use === 'config_file' || provider.saved_key_first);
/** The providers whose saved key GBrain itself can use. */
const usable = (list: SavedList) => list.providers.filter(row => row.saved_key_used && !sharesSignInName(`${row.provider}:default`));

export function CredentialsPage() {
  const [list, setList] = useState<SavedList>();
  const [files, setFiles] = useState<KeyFileList>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [adding, setAdding] = useState<string | null>(() => addLinkName(window.location.hash));
  const [editing, setEditing] = useState<Saved>();
  const [replacing, setReplacing] = useState<Saved>();
  const [removing, setRemoving] = useState<Saved>();
  const [busy, setBusy] = useState('');
  const request = useRef(0);

  const load = async () => {
    const mine = ++request.current;
    try {
      const [next, nextFiles] = await Promise.all([api.savedKeys() as Promise<SavedList>, api.keyFiles() as Promise<KeyFileList>]);
      if (mine === request.current) { setList(next); setFiles(nextFiles); setError(''); }
    } catch (cause) { if (mine === request.current) setError(message(cause, 'The saved credentials are unavailable.')); }
  };
  useEffect(() => {
    void load();
    const onHash = () => { const name = addLinkName(window.location.hash); if (name !== null) setAdding(name); };
    window.addEventListener('hashchange', onHash);
    return () => { request.current++; window.removeEventListener('hashchange', onHash); };
  }, []);

  const closeForm = () => {
    setAdding(null); setEditing(undefined); setReplacing(undefined);
    if (addLinkName(window.location.hash) !== null) window.history.replaceState(null, '', '#credentials');
  };
  /** The form closes only over the new list: a key shown on the old one would vanish when the new one arrives. */
  const saved = async (text: string) => { await load(); closeForm(); setNotice(text); };
  const act = async (id: string, run: () => Promise<{ notice?: string | null }>, done: string) => {
    setBusy(id); setError('');
    let failed = '';
    try { const result = await run(); setNotice(`${done}${result.notice ? ` ${result.notice}` : ''}`); }
    catch (cause) { setNotice(''); failed = message(cause, 'That did not work.'); }
    await load(); setBusy('');
    if (failed) setError(failed);
  };

  const providerOf = (row: Saved) => row.account === 'default' ? list?.providers.find(provider => provider.provider === row.provider) : undefined;
  const nameOf = (row: Saved) => savedName(row, providerOf(row)?.display_name);
  const rows = (list?.connections ?? []).filter(row => row.store === 'vault' && (row.kind === 'api_key' || row.kind === 'bearer') && row.saved_as !== 'gbrain') // GBrain's own, such as the key of a message archive
    .sort((a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: 'base' }));

  return <>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
      <h1 className="page-title" style={{ margin: 0 }}>Credentials</h1>
      <button type="button" className="btn btn-primary" disabled={!list} onClick={() => { setNotice(''); setAdding(''); }}>Add a credential</button>
    </div>
    <p className="grant-help" style={{ fontSize: 13, marginBottom: 20 }}>Save API keys and website logins here instead of pasting them into a chat. They are kept on the computer that runs GBrain.</p>
    {error && <p role="alert" style={{ color: 'var(--error)', marginBottom: 16 }}>{error} <button type="button" className="btn btn-secondary" onClick={() => void load()}>Try again</button></p>}
    {notice && <p role="status" style={{ marginBottom: 16 }}>{notice}</p>}
    {!list && !error && <p role="status">Loading saved credentials…</p>}
    {files && <Encryption now={files.encryption} canShow={files.can_show_keys} csrf={files.csrf_token} onDone={text => { setNotice(text); void load(); }} />}
    {list && !list.can_show_keys && <p style={{ color: 'var(--text-secondary)', marginBottom: 16 }}>You can save keys and passwords here, but not look at them, because this address is public. Open this page over your private network to see one.</p>}
    {list && rows.length === 0 && <p>No keys or website logins yet.</p>}
    {rows.length > 0 && <div style={{ overflowX: 'auto' }}><table className="keys-table" aria-label="Saved credentials">
      <thead><tr><th>Name</th><th>Username</th><th>Key or password</th><th>Saved</th><th><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>{rows.map(row => {
        const provider = providerOf(row);
        const name = nameOf(row);
        const on = provider?.saved_key === 'on';
        const switchable = provider?.saved_key_used === true && (on || provider.saved_key === 'off'); // expired or unreadable here says nothing about the switch
        const link = row.url ? websiteLink(row.url) : null;
        const buttons = !sharesSignInName(row.credential_id);
        return <tr key={row.credential_id}>
          <td style={{ maxWidth: 340, overflowWrap: 'anywhere' }}><strong>{name}</strong>
            {row.url && <div>{link ? <a href={link} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)' }}>{row.url}</a> : row.url}</div>}
            {row.label && <div style={{ color: 'var(--text-secondary)' }}>{row.label}</div>}
            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--text-muted)' }}>{row.credential_id}</div>
            {switchable && <div style={{ marginTop: 6 }}>GBrain uses it: <button type="button" role="switch" aria-checked={on} aria-label={`GBrain uses ${name}`} className="btn btn-secondary" disabled={busy !== ''}
              onClick={() => void act(row.credential_id, () => api.useSavedKey(row.credential_id, !on, row.grant_generation, list!.csrf_token), on ? `GBrain stopped using ${name}. The key is still saved.` : `GBrain may use ${name}.`)}>{on ? 'On' : 'Off'}</button></div>}
            {provider?.saved_key_used && !switchable && <div style={{ color: 'var(--text-secondary)' }}>GBrain isn’t using it.</div>}
            {provider?.saved_key_used && provider.saved_key_note && <div className="grant-help" style={{ margin: '4px 0 0' }}>{provider.saved_key_note}</div>}
            {provider?.key_in_use === 'saved' && provider.fallback_key !== 'none' && <div className="grant-help" style={{ margin: '4px 0 0' }}>GBrain uses it before {provider.fallback_env_var_name ?? 'the key in config.json'}.</div>}</td>
          <td data-label="Username" style={{ overflowWrap: 'anywhere' }}>{row.username ?? '—'}</td>
          {buttons ? <><td data-label={isLogin(row) ? 'Password' : 'Key'}><ShownSecret key={`${row.credential_id}:${row.grant_generation}`} id={row.credential_id} name={name} allowed={list!.can_show_keys && busy === ''} csrf={list!.csrf_token} /></td>
            <td data-label="Saved">{day(row.connected_at)}{row.status === 'expired' && <div><span className="badge badge-error">Expired</span></div>}</td>
            <td style={{ whiteSpace: 'nowrap' }}>
              <button type="button" className="btn btn-secondary" disabled={busy !== ''} aria-label={`Edit ${name}`} onClick={() => { setNotice(''); setEditing(row); }}>Edit</button>{' '}
              <button type="button" className="btn btn-secondary" disabled={busy !== ''} aria-label={`Replace ${name}`} onClick={() => { setNotice(''); setReplacing(row); }}>Replace</button>{' '}
              <button type="button" className="btn btn-danger" disabled={busy !== ''} aria-label={`Remove ${name}`} onClick={() => { setNotice(''); setRemoving(row); }}>Remove</button>
            </td></>
            : <td colSpan={3} style={{ color: 'var(--text-secondary)' }}>This name belongs to a sign-in of its own, so this key can only be changed with <code>gbrain creds</code> on the computer that runs GBrain.</td>}
        </tr>;
      })}</tbody>
    </table></div>}
    {files && <KeyFiles list={files} onDone={text => { setNotice(text); void load(); }} />}
    <Payments />
    <AgentLogins />
    {list && adding !== null && <AddCredential key={`new:${adding}`} suggested={adding} list={list} onClose={closeForm} onSaved={saved} />}
    {list && editing && <EditDetails row={editing} name={nameOf(editing)} csrf={list.csrf_token} onClose={closeForm} onSaved={saved} />}
    {list && replacing && <ReplaceSecret row={replacing} provider={providerOf(replacing)} name={nameOf(replacing)} csrf={list.csrf_token} onClose={closeForm} onSaved={saved} />}
    {removing && list && <Dialog title={`Remove ${nameOf(removing)}?`} titleId="remove-title" onClose={() => setRemoving(undefined)}>
      <p style={{ marginBottom: 16 }}>It will be gone for good. GBrain keeps no copy. {isLogin(removing) ? 'Your account at the website stays as it is.' : 'The key also keeps working at its provider until you cancel it there.'}</p>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button type="button" className="btn btn-secondary" data-autofocus onClick={() => setRemoving(undefined)}>Keep it</button>
        <button type="button" className="btn btn-danger" onClick={() => { const row = removing; setRemoving(undefined); void act(row.credential_id, () => api.removeSavedKey(row.credential_id, row.grant_generation, list.csrf_token), `${nameOf(row)} is removed.`); }}>Remove for good</button>
      </div>
    </Dialog>}
  </>;
}

/** The secret is only ever in this component's state, and leaves it after 30 seconds or when the page is left. */
function ShownSecret({ id, name, allowed, csrf }: { id: string; name: string; allowed: boolean; csrf: string }) {
  const { value: secret, left, show: showBriefly, hide, active } = useBriefly<string>();
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(false);
  useEffect(() => { if (secret === undefined) setCopied(false); }, [secret]);
  const show = async () => {
    setLoading(true); setError('');
    try { showBriefly((await api.showSavedKey(id, csrf) as { secret: string }).secret); }
    catch (cause) { if (active.current) setError(message(cause, 'It could not be shown.')); }
    finally { if (active.current) setLoading(false); }
  };
  const copy = async () => { if (await copyText(secret!)) setCopied(true); else setError('Select it above and copy it yourself.'); };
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

interface Details { name: string; url: string; username: string; note: string }

/** Everything about a credential except its secret. A login asks for the website first, because that names it. */
function DetailFields({ login, value, disabled, namePlaceholder, onChange, secret }: { login: boolean; value: Details; disabled: boolean; namePlaceholder?: string; onChange: (next: Details) => void; secret?: ReactNode }) {
  const field = (key: keyof Details, label: string, maxLength: number, placeholder = '', focus = false) => <>
    <label htmlFor={`credential-${key}`}>{label}</label>
    <input id={`credential-${key}`} value={value[key]} disabled={disabled} maxLength={maxLength} placeholder={placeholder} autoComplete="off" autoCapitalize="none" spellCheck={false} {...(focus ? { 'data-autofocus': true } : {})} onChange={event => onChange({ ...value, [key]: event.target.value })} style={{ marginBottom: 16 }} />
  </>;
  return login ? <>
    {field('url', 'Website', 2048, 'example.com', true)}
    {field('username', 'Username or email', 320)}
    {secret}
    {field('name', 'Name (optional)', 128, namePlaceholder)}
    {field('note', 'Note (optional)', 128)}
  </> : <>
    {field('name', 'Name', 128, namePlaceholder, !value.name)}
    {secret}
    {field('url', 'Website or host (optional)', 2048, 'api.example.com')}
    {field('username', 'Username or key ID (optional)', 320)}
    {field('note', 'Note (optional)', 128)}
  </>;
}

const SECRET_INPUT = { type: 'password', autoComplete: 'new-password', spellCheck: false, style: { marginBottom: 16 } } as const;
const Buttons = ({ saving, ready, text, onClose }: { saving: boolean; ready: boolean; text: string; onClose: () => void }) => <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
  <button type="button" className="btn btn-secondary" disabled={saving} onClick={onClose}>Cancel</button>
  <button type="submit" className="btn btn-primary" disabled={saving || !ready}>{saving ? 'Saving…' : text}</button>
</div>;
const Problem = ({ text }: { text: string }) => text ? <p role="alert" style={{ color: 'var(--error)', marginBottom: 12 }}>{text}</p> : null;
const failure = (cause: unknown) => cause instanceof ApiError && cause.status === 409
  ? 'This was saved or changed somewhere else in the meantime. Nothing was changed. Close this and look at the list again.'
  : message(cause, 'It was not saved.');

function AddCredential({ suggested, list, onClose, onSaved }: { suggested: string; list: SavedList; onClose: () => void; onSaved: (text: string) => void }) {
  const providers = usable(list);
  const [login, setLogin] = useState(false);
  const [details, setDetails] = useState<Details>({ name: list.providers.find(row => row.provider === suggested)?.display_name ?? suggested, url: '', username: '', note: '' });
  const [secret, setSecret] = useState('');
  const [use, setUse] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const name = details.name.trim() || (login ? websiteName(details.url) : '');
  const used = new Set(list.connections.map(row => row.credential_id));
  const id = newId(name, login, used);
  const provider = login ? undefined : providers.find(row => `${row.provider}:default` === newId(name, false, new Set()));
  const usedByGBrain = provider !== undefined && id === `${provider.provider}:default`;
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setSaving(true); setError('');
    try {
      const result = await api.saveKey(id, { secret, save_mode: 'save_unverified', expected_generation: null, title: name, saved_as: login ? 'login' : 'key', url: details.url, username: details.username,
        ...(details.note.trim() ? { label: details.note } : {}), ...(usedByGBrain ? { enabled: use, ...(use && goesFirst(provider) ? { use_first: true } : {}) } : {}) }, list.csrf_token) as { notice: string | null };
      setSecret('');
      onSaved(`${name} is saved.${usedByGBrain && use && result.notice ? ` ${result.notice}` : ''}`);
    } catch (cause) { setError(failure(cause)); setSaving(false); }
  };
  return <Dialog title="Add a credential" titleId="add-title" onClose={onClose} busy={saving}>
    <form onSubmit={submit} autoComplete="off">
      <fieldset disabled={saving} style={{ border: 0, padding: 0, margin: '0 0 16px', display: 'flex', gap: 20 }}>
        <legend className="sr-only">What do you want to save?</legend>
        {([[false, 'Key'], [true, 'Website login']] as const).map(([value, text]) => <label key={text} className="checkbox-label">
          <input type="radio" name="credential-type" checked={login === value} onChange={() => setLogin(value)} />{text}</label>)}
      </fieldset>
      <DetailFields key={String(login)} login={login} value={details} disabled={saving} onChange={setDetails} namePlaceholder={login ? websiteName(details.url) : 'For example: OpenAI, or Router'} secret={<>
        <label htmlFor="credential-secret">{login ? 'Password' : 'Key'}</label>
        <input id="credential-secret" {...SECRET_INPUT} value={secret} disabled={saving} {...(!login && details.name ? { 'data-autofocus': true } : {})} onChange={event => setSecret(event.target.value)} />
      </>} />
      {usedByGBrain && <label className="checkbox-label" style={{ marginBottom: 16 }}>
        <input type="checkbox" checked={use} disabled={saving} onChange={event => setUse(event.target.checked)} />Let GBrain use this {provider.display_name} key</label>}
      {provider && !usedByGBrain && <p className="grant-help">A key for {provider.display_name} is saved already. This one is saved beside it, and GBrain doesn’t use it. To change the one GBrain uses, close this and choose Replace beside it.</p>}
      <Problem text={error} />
      <Buttons saving={saving} ready={!!name && !!secret.trim()} text="Save" onClose={onClose} />
    </form>
  </Dialog>;
}

function EditDetails({ row, name, csrf, onClose, onSaved }: { row: Saved; name: string; csrf: string; onClose: () => void; onSaved: (text: string) => void }) {
  const before: Details = { name: row.title ?? '', url: row.url ?? '', username: row.username ?? '', note: row.label ?? '' };
  const [details, setDetails] = useState(before);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const sent = ([['name', 'title'], ['url', 'url'], ['username', 'username'], ['note', 'label']] as const).filter(([key]) => details[key].trim() !== before[key]);
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setSaving(true); setError('');
    try {
      await api.editSavedKey(row.credential_id, { expected_generation: row.grant_generation, ...Object.fromEntries(sent.map(([key, field]) => [field, details[key].trim() || null])) }, csrf);
      onSaved('The change is saved.');
    } catch (cause) { setError(failure(cause)); setSaving(false); }
  };
  return <Dialog title={`Edit ${name}`} titleId="edit-title" onClose={onClose} busy={saving}>
    <form onSubmit={submit} autoComplete="off">
      <DetailFields login={isLogin(row)} value={details} disabled={saving} onChange={setDetails} namePlaceholder={savedName({ ...row, title: null })} />
      <p className="grant-help">The {isLogin(row) ? 'password' : 'key'} stays as it is. To change it, use Replace.</p>
      <Problem text={error} />
      <Buttons saving={saving} ready={sent.length > 0} text="Save changes" onClose={onClose} />
    </form>
  </Dialog>;
}

function ReplaceSecret({ row, provider, name, csrf, onClose, onSaved }: { row: Saved; provider: Provider | undefined; name: string; csrf: string; onClose: () => void; onSaved: (text: string) => void }) {
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const what = isLogin(row) ? 'password' : 'key';
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setSaving(true); setError('');
    try {
      const result = await api.saveKey(row.credential_id, { secret, save_mode: 'save_unverified', expected_generation: row.grant_generation, kind: row.kind, ...(row.scopes.length ? { scopes: row.scopes } : {}), mutating: row.mutating, offline_capable: row.offline_capable, ...(row.label ? { label: row.label } : {}), ...(provider && provider.saved_key !== 'off' && goesFirst(provider) ? { use_first: true } : {}) }, csrf) as { notice: string | null };
      setSecret('');
      onSaved(`The new ${what} for ${name} is saved.${result.notice ? ` ${result.notice}` : ''}`);
    } catch (cause) { setError(failure(cause)); setSaving(false); }
  };
  return <Dialog title={`Replace the ${what} for ${name}`} titleId="replace-title" onClose={onClose} busy={saving}>
    <form onSubmit={submit} autoComplete="off">
      <p style={{ marginBottom: 16 }}>The {what} that is saved now will be gone for good. GBrain keeps no copy. The name, website, username and note stay.</p>
      <label htmlFor="credential-secret">New {what}</label>
      <input id="credential-secret" {...SECRET_INPUT} data-autofocus value={secret} disabled={saving} onChange={event => setSecret(event.target.value)} />
      <Problem text={error} />
      <Buttons saving={saving} ready={!!secret.trim()} text={`Replace ${what}`} onClose={onClose} />
    </form>
  </Dialog>;
}
