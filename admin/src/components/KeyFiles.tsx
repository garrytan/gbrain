import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { api } from '../api';
import { copyText, saveToComputer, useBriefly } from './Briefly';
import { Dialog } from './Dialog';
import { stillToDo, type EncryptionState, type Notice } from './Encryption';
import { fileId } from '../lib/saved-keys';

interface KeyFile { id: string; type: string | null; state: 'ready' | 'unverified' | 'invalid'; reason: string | null; backed_up: boolean; version_id: string | null; size: number | null; saved_at: string | null; fingerprint: string | null }
export interface KeyFileList { csrf_token: string; can_show_keys: boolean; encryption: EncryptionState; files: KeyFile[] }

const MAX_BYTES = 1_048_576;
const message = (cause: unknown) => cause instanceof Error && cause.message ? cause.message : 'That did not work.';
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '—';
const sizeOf = (bytes: number | null) => bytes === null ? '' : bytes < 1024 ? `${bytes} bytes` : `${Math.ceil(bytes / 1024)} KB`;

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}
/** The text of a file, or null when it isn't one that can be read on a page. */
function asText(bytes: Uint8Array): string | null {
  if (bytes.length > 65_536) return null;
  try { const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); return text.includes('\0') ? null : text; } catch { return null; }
}

/** Files such as SSH keys. They exist only encrypted, so there are none before encryption is set up. */
export function KeyFiles({ list, onDone }: { list: KeyFileList; onDone: (text: string) => void }) {
  const [saving, setSaving] = useState<{ replacing?: KeyFile }>();
  const [removing, setRemoving] = useState<KeyFile>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ready = list.encryption.state === 'on';
  const remove = async (file: KeyFile) => {
    setRemoving(undefined); setBusy(true); setError('');
    try { const done = await api.removeKeyFile(file.id, file.version_id, list.csrf_token) as { notices: Notice[] }; onDone(`${file.id} is removed.${stillToDo(done.notices)}`); } catch (cause) { setError(message(cause)); }
    setBusy(false);
  };
  return <section aria-labelledby="key-files-title" style={{ marginTop: 40 }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
      <h2 id="key-files-title" style={{ fontSize: 18, margin: 0 }}>Private key files</h2>
      <button type="button" className="btn btn-secondary" disabled={!ready} onClick={() => setSaving({})}>Add a file</button>
    </div>
    <p className="grant-help" style={{ fontSize: 13, marginBottom: 16 }}>Keep SSH keys and other secret files here, encrypted. {ready ? 'The original file on your computer stays as it is.' : list.encryption.state === 'locked' ? 'Open your saved sign-ins above first.' : 'Set up encryption above first.'}</p>
    {error && <p role="alert" style={{ color: 'var(--error)', marginBottom: 12 }}>{error}</p>}
    {ready && list.files.length === 0 && <p>No files yet.</p>}
    {list.files.length > 0 && <div style={{ overflowX: 'auto' }}><table className="keys-table" aria-labelledby="key-files-title">
      <thead><tr><th>Name</th><th>File</th><th>Saved</th><th><span className="sr-only">Actions</span></th></tr></thead>
      <tbody>{list.files.map(file => <tr key={file.id}>
        <td><strong>{file.id}</strong><div className="grant-help" style={{ margin: '4px 0 0', overflowWrap: 'anywhere' }}>{file.type === 'ssh_private_key' ? 'SSH key' : 'File'}{file.size !== null && `, ${sizeOf(file.size)}`}{file.fingerprint && <><br />{file.fingerprint}</>}</div></td>
        <td>{file.state === 'ready' ? <ShownFile key={file.version_id} file={file} allowed={list.can_show_keys} csrf={list.csrf_token} />
          : <span style={{ color: 'var(--text-secondary)' }}>{file.state === 'unverified' ? <>Restored from a backup. To use it, run <code>gbrain custody accept {file.id}</code> on the computer that runs GBrain.</> : <>GBrain can’t open it now. Run <code>gbrain custody doctor</code> there to see why.</>}</span>}</td>
        <td data-label="Saved">{day(file.saved_at)}{!file.backed_up && <div className="grant-help" style={{ margin: '4px 0 0' }}>Not backed up away from this computer</div>}</td>
        <td style={{ whiteSpace: 'nowrap' }}>{file.version_id && file.state === 'ready' && <>
          <button type="button" className="btn btn-secondary" disabled={busy} aria-label={`Replace ${file.id}`} onClick={() => setSaving({ replacing: file })}>Replace</button>{' '}
          <button type="button" className="btn btn-danger" disabled={busy} aria-label={`Remove ${file.id}`} onClick={() => setRemoving(file)}>Remove</button></>}</td>
      </tr>)}</tbody>
    </table></div>}
    {saving && <SaveFile list={list} replacing={saving.replacing} onClose={() => setSaving(undefined)} onSaved={text => { setSaving(undefined); onDone(text); }} />}
    {removing && <Dialog title={`Remove ${removing.id}?`} titleId="remove-file-title" onClose={() => setRemoving(undefined)}>
      <p style={{ marginBottom: 16 }}>It will be gone for good from this computer. Backups that already hold it keep it. The key also keeps working wherever it is accepted until you take it out there.</p>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button type="button" className="btn btn-secondary" data-autofocus onClick={() => setRemoving(undefined)}>Keep it</button>
        <button type="button" className="btn btn-danger" onClick={() => void remove(removing)}>Remove for good</button>
      </div>
    </Dialog>}
  </section>;
}

function ShownFile({ file, allowed, csrf }: { file: KeyFile; allowed: boolean; csrf: string }) {
  const { value, left, show, hide, active } = useBriefly<{ bytes: Uint8Array; name: string }>();
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(false);
  useEffect(() => { if (value === undefined) setCopied(false); }, [value]);
  const open = async () => {
    setLoading(true); setError('');
    try {
      const got = await api.showKeyFile(file.id, file.version_id, csrf) as { filename: string | null; content_base64: string };
      show({ bytes: Uint8Array.from(atob(got.content_base64), char => char.charCodeAt(0)), name: got.filename ?? file.id });
    } catch (cause) { if (active.current) setError(message(cause)); }
    if (active.current) setLoading(false);
  };
  if (value === undefined) return <>
    <button type="button" className="btn btn-secondary" aria-label={`Show ${file.id}`} disabled={!allowed || loading} onClick={() => void open()}>{loading ? 'Opening…' : 'Show'}</button>
    {error && <p role="alert" className="grant-help" style={{ maxWidth: 280 }}>{error}</p>}
  </>;
  const text = asText(value.bytes);
  return <div>
    {text === null ? <p>This file isn’t text. Save it to look at it.</p>
      : <pre style={{ fontFamily: 'var(--font-mono)', fontSize: 12, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 240, overflowY: 'auto', margin: 0 }}>{text}</pre>}
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' }}>
      {text !== null && <button type="button" className="btn btn-secondary" aria-label={`Copy ${file.id}`} onClick={() => void copyText(text).then(worked => worked ? setCopied(true) : setError('Select it above and copy it yourself.'))}>{copied ? 'Copied' : 'Copy'}</button>}
      <button type="button" className="btn btn-secondary" aria-label={`Save ${file.id} to this device`} onClick={() => saveToComputer(value.name, value.bytes)}>Save to this device</button>
      <button type="button" className="btn btn-secondary" aria-label={`Hide ${file.id}`} onClick={hide}>Hide</button>
      <span style={{ color: 'var(--text-secondary)' }}>Hides in {left}s</span>
    </div>
    {error && <p role="alert" className="grant-help">{error}</p>}
  </div>;
}

function SaveFile({ list, replacing, onClose, onSaved }: { list: KeyFileList; replacing?: KeyFile; onClose: () => void; onSaved: (text: string) => void }) {
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState<{ name: string; bytes: Uint8Array }>();
  const [pasted, setPasted] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const id = replacing?.id ?? fileId(name.trim() || chosen?.name || '', new Set(list.files.map(file => file.id)));
  const choose = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    setError(''); setChosen(undefined);
    if (!file) return;
    if (file.size > MAX_BYTES) { setError('That file is larger than 1 MB.'); return; }
    setChosen({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  };
  // Private key files end with a line break, and programs such as ssh refuse one that lost it while it was copied.
  const bytes = chosen?.bytes ?? (pasted.trim() ? new TextEncoder().encode(pasted.endsWith('\n') ? pasted : `${pasted}\n`) : null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!bytes) return;
    setSaving(true); setError('');
    try {
      const done = await api.saveKeyFile({ id, content_base64: toBase64(bytes), ...(chosen ? { filename: chosen.name } : {}), ...(replacing ? { expected_version: replacing.version_id } : {}) }, list.csrf_token) as { notices: Notice[] };
      setPasted(''); setChosen(undefined);
      onSaved(`${id} is ${replacing ? 'replaced' : 'saved'}.${stillToDo(done.notices)}`);
    } catch (cause) { setError(message(cause)); setSaving(false); }
  };
  return <Dialog title={replacing ? `Replace ${replacing.id}` : 'Add a file'} titleId="key-file-title" onClose={onClose} busy={saving}>
    <form onSubmit={submit} autoComplete="off">
      {replacing && <p style={{ marginBottom: 16 }}>GBrain keeps the file saved now as the version before. Any older one is gone for good.</p>}
      <label htmlFor="key-file">File</label>
      <input id="key-file" type="file" data-autofocus disabled={saving} onChange={event => void choose(event)} style={{ marginBottom: 16 }} />
      {!chosen && <><label htmlFor="key-file-text">Or paste its content</label>
        <textarea id="key-file-text" rows={4} value={pasted} disabled={saving} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={event => setPasted(event.target.value)} style={{ marginBottom: 16, fontFamily: 'var(--font-mono)', fontSize: 12 }} /></>}
      {!replacing && <><label htmlFor="key-file-name">Name</label>
        <input id="key-file-name" value={name} disabled={saving} maxLength={60} placeholder={chosen ? id : 'For example: deploy key'} autoComplete="off" onChange={event => setName(event.target.value)} style={{ marginBottom: 8 }} />
        {(name.trim() || chosen) && <p className="grant-help">Saved as {id}</p>}</>}
      {error && <p role="alert" style={{ color: 'var(--error)', marginBottom: 12 }}>{error}</p>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button type="button" className="btn btn-secondary" disabled={saving} onClick={onClose}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={saving || !bytes || (!replacing && !name.trim() && !chosen)}>{saving ? 'Saving…' : replacing ? 'Replace' : 'Save'}</button>
      </div>
    </form>
  </Dialog>;
}
