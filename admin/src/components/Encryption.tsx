import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { copyText, saveToComputer } from './Briefly';
import { Dialog } from './Dialog';

export interface Notice { code: string; message: string }
export interface EncryptionState {
  state: 'off' | 'unconfirmed' | 'on' | 'locked' | 'unavailable'; keys_encrypted?: boolean; readable_sign_ins?: string[]; recovery_id?: string; recovery_key_files?: string[]; machine_key_folder?: string; message?: string;
}

const message = (cause: unknown) => cause instanceof Error && cause.message ? cause.message : 'That did not work.';
/** What the owner still has to do. That the keys are encrypted is said by the page itself. */
export const stillToDo = (notices: Notice[]) => notices.filter(notice => !['custody_saved_keys_encrypted', 'custody_sign_in_readable'].includes(notice.code)).map(notice => ` ${notice.message}`).join('');

/** Says what is still kept as plain text, and leads the owner to encryption. */
export function Encryption({ now, canShow, csrf, onDone }: { now: EncryptionState; canShow: boolean; csrf: string; onDone: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const encryptNow = async () => {
    setBusy(true); setError('');
    try {
      const done = await api.encryptSaved(csrf) as { encryption: EncryptionState; notices: Notice[] };
      if (done.encryption.keys_encrypted) onDone(`Your saved credentials are encrypted.${stillToDo(done.notices)}`); else setError(stillToDo(done.notices).trim());
    } catch (cause) { setError(message(cause)); }
    setBusy(false);
  };
  if (now.state === 'unavailable') return <p role="alert" style={{ color: 'var(--error)', marginBottom: 16 }}>{now.message}</p>;
  const readable = now.readable_sign_ins ?? [];
  if (now.state === 'on' && now.keys_encrypted !== false) return <div className={readable.length > 0 ? 'card' : undefined} style={{ marginBottom: 20 }}>
    {readable.length > 0 && <>
      <ul style={{ margin: '0 0 12px', paddingLeft: 18 }}>{readable.map(text => <li key={text} style={{ overflowWrap: 'anywhere', marginBottom: 6 }}>{text}</li>)}</ul>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void encryptNow()}>{busy ? 'Encrypting…' : 'Try again now'}</button>
      {error && <p role="alert" style={{ color: 'var(--error)', marginTop: 12 }}>{error}</p>}
    </>}
    <p className="grant-help" style={{ margin: readable.length > 0 ? '12px 0 0' : 0 }}>Encryption is on. It doesn’t cover the sign-ins that other programs keep for themselves, such as Signal on a linked computer.</p>
  </div>;
  return <div className="card" style={{ marginBottom: 20 }}>
    <p role={now.state === 'locked' ? 'alert' : undefined} style={{ marginBottom: 12, overflowWrap: 'anywhere' }}>{now.state === 'locked' ? now.message : now.state === 'on'
      ? 'What you save here is kept as plain text on the computer that runs GBrain, because encryption was switched off there.'
      : 'What you save here is kept as plain text on the computer that runs GBrain until you set up encryption. It takes about two minutes.'}</p>
    <button type="button" className="btn btn-primary" disabled={busy} onClick={() => now.state === 'on' ? void encryptNow() : setOpen(true)}>{now.state === 'on' ? busy ? 'Encrypting…' : 'Encrypt it now' : now.state === 'locked' ? 'Use my recovery key' : 'Set up encryption'}</button>
    {error && <p role="alert" style={{ color: 'var(--error)', marginTop: 12 }}>{error}</p>}
    {open && <SetUp now={now} canShow={canShow} csrf={csrf} onClose={() => setOpen(false)} onDone={text => { setOpen(false); onDone(text); }} />}
  </div>;
}

/** The recovery key is only ever in this component's state, and gone when the window closes. Nothing is set up before it is pasted back. */
function SetUp({ now, canShow, csrf, onClose, onDone }: { now: EncryptionState; canShow: boolean; csrf: string; onClose: () => void; onDone: (text: string) => void }) {
  const [step, setStep] = useState<'start' | 'save' | 'paste'>(now.state === 'unconfirmed' || now.state === 'locked' ? 'paste' : 'start');
  const [made, setMade] = useState<{ recovery_id: string; recovery_key: string }>();
  const [typed, setTyped] = useState('');
  const [place, setPlace] = useState('');
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const files = now.recovery_key_files ?? [];
  // A browser can keep a page that was left and show it again with everything on it. Closing drops the key.
  useEffect(() => { window.addEventListener('pagehide', onClose); return () => window.removeEventListener('pagehide', onClose); }, [onClose]);

  const make = async () => {
    setBusy(true); setError('');
    try { setMade(await api.newRecoveryKey(csrf) as typeof made); setStep('save'); } catch (cause) { setError(message(cause)); }
    setBusy(false);
  };
  const confirm = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const done = await api.confirmRecoveryKey({ recovery_key: typed.trim(), ...(made ? { recovery_id: made.recovery_id } : {}), ...(place.trim() ? { machine_key_path: place.trim() } : {}) }, csrf) as { confirmed: boolean; encryption: EncryptionState; notices: Notice[] };
      if (done.confirmed) {
        setTyped(''); setMade(undefined);
        onDone(`${now.state === 'locked' ? '' : done.encryption.keys_encrypted ? 'Encryption is on. What you save here is encrypted from now on.' : 'Your recovery key is confirmed.'}${stillToDo(done.notices)}`);
        return;
      }
      setError(stillToDo(done.notices).trim());
    } catch (cause) { setError(message(cause)); }
    setBusy(false);
  };

  return <Dialog title={now.state === 'locked' ? 'Use my recovery key' : 'Set up encryption'} titleId="encryption-title" onClose={onClose} busy={busy}>
    {step === 'start' && <>
      <p style={{ marginBottom: 12 }}>You get a <strong>recovery key</strong>, one long line. With it and a backup, you get everything back if this computer is lost. GBrain doesn’t keep it and can’t show it again.</p>
      <p style={{ marginBottom: 16 }}>Have two places ready that are not on the computer that runs GBrain. A password manager and a printed page work well.</p>
      {!canShow && <p style={{ color: 'var(--text-secondary)', marginBottom: 16 }}>A recovery key is only shown over your private network, and this address is public. Open this page over your private network, or paste a recovery key you already have.</p>}
    </>}
    {step === 'save' && made && <>
      <p style={{ marginBottom: 12 }}>Save this recovery key in <strong>two places</strong> away from the computer that runs GBrain. It won’t be shown again after this window closes.</p>
      <code data-testid="recovery-key" style={{ display: 'block', fontFamily: 'var(--font-mono)', fontSize: 13, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', padding: 12, border: '1px solid var(--border)', marginBottom: 12 }}>{made.recovery_key}</code>
      <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
        <button type="button" className="btn btn-secondary" data-autofocus onClick={() => void copyText(made.recovery_key).then(worked => worked ? setCopied(true) : setError('Select the key above and copy it yourself.'))}>{copied ? 'Copied' : 'Copy'}</button>
        <button type="button" className="btn btn-secondary" onClick={() => saveToComputer(`gbrain-recovery-key-${made.recovery_id}.txt`, `${made.recovery_key}\n`)}>Save as a file</button>
      </div>
    </>}
    {step === 'paste' && <form onSubmit={confirm} autoComplete="off">
      <p style={{ marginBottom: 16 }}>{made ? 'Now paste the key back from one of the two places. That proves it was saved.' : 'Paste your recovery key from where you saved it.'}</p>
      {files.length > 0 && <p style={{ marginBottom: 16 }}>A copy of it is still on the computer that runs GBrain, at <code style={{ overflowWrap: 'anywhere' }}>{files.join(', ')}</code>. Save it in two other places first, then delete that file.</p>}
      <label htmlFor="recovery-key">Recovery key</label>
      <input id="recovery-key" type="password" data-autofocus autoComplete="off" autoCapitalize="none" spellCheck={false} value={typed} disabled={busy} onChange={event => setTyped(event.target.value)} style={{ marginBottom: 16 }} />
      {(now.state === 'off' || now.state === 'locked') && <details style={{ marginBottom: 16 }}>
        <summary>Where this computer keeps its own key</summary>
        <p className="grant-help">GBrain opens your credentials with a second key that stays on the computer that runs it, in <code style={{ overflowWrap: 'anywhere' }}>{now.machine_key_folder}</code>. That folder has to survive a restart or a new install. If only some folders do, name a file in one of them, outside <code>.gbrain</code>. A key that your host put there already, as a secret file, is used as it is.</p>
        <label htmlFor="machine-key">File for that key (optional)</label>
        <input id="machine-key" value={place} disabled={busy} autoCapitalize="none" spellCheck={false} placeholder={`${now.machine_key_folder}/…`} onChange={event => setPlace(event.target.value)} />
      </details>}
    </form>}
    {error && <p role="alert" style={{ color: 'var(--error)', marginBottom: 12 }}>{error}</p>}
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
      {step === 'start' && <><button type="button" className="btn btn-secondary" disabled={busy} onClick={() => { setError(''); setStep('paste'); }}>I already have a recovery key</button>
        <button type="button" className="btn btn-primary" data-autofocus disabled={busy || !canShow} onClick={() => void make()}>{busy ? 'Making it…' : 'Show my recovery key'}</button></>}
      {step === 'save' && <button type="button" className="btn btn-primary" onClick={() => { setError(''); setCopied(false); setStep('paste'); }}>I saved it in two places</button>}
      {step === 'paste' && <>{now.state === 'off' && <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => { setError(''); setTyped(''); setStep(made ? 'save' : 'start'); }}>Back</button>}
        <button type="button" className="btn btn-primary" disabled={busy || !typed.trim()} onClick={event => void confirm(event)}>{busy ? now.state === 'locked' ? 'Opening…' : 'Turning it on…' : now.state === 'locked' ? 'Open my saved sign-ins' : 'Turn on encryption'}</button></>}
    </div>
  </Dialog>;
}
