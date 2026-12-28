import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { canUsePasskeys, onPhone, passkeyProblem, protectCard, readCard } from '../lib/card';
import { Dialog } from './Dialog';

interface Receipt { id: string; status: string; message: string; shop_says: string | null; order_number: string | null; shop: string; item: string; total: string; card_last4: string | null; requested_at: string }
interface PaymentState { csrf_token: string; enabled: boolean; card: { last4: string; saved_at: string; origin: string } | null; new_salt: string; browser: { url: string | null; token_saved: boolean }; purchases: Receipt[] }

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const WORDS: Record<string, string> = { requested: 'Waiting for you', opening: 'Opening', ready: 'Waiting for you', paying: 'Paying', confirmed: 'Order confirmed', bank: 'Finish it in Aside', unknown: 'Not sure', refused: 'Not paid', declined: 'You said no', expired: 'Too late' };

/** The card agents can ask to pay with, its switch, and a receipt for every attempt. */
export function Payments() {
  const [now, setNow] = useState<PaymentState>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState<'' | 'card' | 'browser' | 'remove'>('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { void api.payments().then(next => setNow(next as PaymentState), cause => setError(passkeyProblem(cause))); }, []);
  const change = async (what: Parameters<typeof api.changePayments>[0], body: Record<string, unknown>, done: string) => {
    setBusy(true); setError('');
    try { setNow(await api.changePayments(what, body, now!.csrf_token) as PaymentState); setNotice(done); setOpen(''); } catch (cause) { setError(passkeyProblem(cause)); }
    setBusy(false);
  };
  return <section aria-labelledby="payments-title" style={{ marginTop: 36 }}>
    <h2 id="payments-title" style={{ fontSize: 18, marginBottom: 6 }}>Card payments</h2>
    <p className="grant-help" style={{ fontSize: 13, marginBottom: 16 }}>Your agent can ask to buy something. You say yes on your phone, and GBrain fills the checkout in your Aside browser. The agent never gets the card. It works only while that computer is on with Aside open. The switch below stops it at once.</p>
    {error && !open && <p role="alert" style={{ color: 'var(--error)', marginBottom: 12 }}>{error}</p>}
    {notice && <p role="status" style={{ marginBottom: 12 }}>{notice}</p>}
    {now && <div className="card" style={{ marginBottom: 16, display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
        <span>{now.card ? <>Card ending <strong>{now.card.last4}</strong></> : 'No card saved.'}</span>
        <span style={{ display: 'flex', gap: 8 }}><button type="button" className={`btn ${now.card ? 'btn-secondary' : 'btn-primary'}`} onClick={() => { setNotice(''); setError(''); setOpen('card'); }}>{now.card ? 'Replace card' : 'Add a card'}</button>
          {now.card && <button type="button" className="btn btn-danger" onClick={() => { setNotice(''); setError(''); setOpen('remove'); }}>Remove card</button>}</span>
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ overflowWrap: 'anywhere' }}>{now.browser.url ? `Aside browser: ${new URL(now.browser.url).host}` : 'No browser set up.'}</span>
        <button type="button" className="btn btn-secondary" onClick={() => { setNotice(''); setError(''); setOpen('browser'); }}>{now.browser.url ? 'Change' : 'Set up the browser'}</button>
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
        <span>Card payments</span>
        <button type="button" role="switch" aria-checked={now.enabled} aria-label="Card payments" className="btn btn-secondary" disabled={busy}
          onClick={() => void change('switch', { enabled: !now.enabled }, now.enabled ? 'Card payments are off. No new payment starts.' : 'Card payments are on. Each one still needs your yes.')}>{now.enabled ? 'On' : 'Off'}</button>
      </div>
    </div>}
    {now && now.purchases.length > 0 && <div style={{ overflowX: 'auto' }}><table className="keys-table" aria-label="Card payment receipts">
      <thead><tr><th>When</th><th>Shop and item</th><th>Total</th><th>Result</th></tr></thead>
      <tbody>{now.purchases.map(row => <tr key={row.id}>
        <td data-label="When" style={{ whiteSpace: 'nowrap' }}>{when(row.requested_at)}</td>
        <td data-label="Shop" style={{ overflowWrap: 'anywhere' }}><a href={`/pay/${row.id}`} style={{ color: 'var(--accent)' }}>{new URL(row.shop).host}</a><div style={{ color: 'var(--text-secondary)' }}>{row.item}</div></td>
        <td data-label="Total" style={{ whiteSpace: 'nowrap' }}>{row.total}{row.card_last4 && <div style={{ color: 'var(--text-secondary)' }}>card {row.card_last4}</div>}</td>
        <td data-label="Result"><strong>{WORDS[row.status] ?? row.status}</strong><div style={{ color: 'var(--text-secondary)' }}>{row.message}{row.shop_says && ` The shop says: “${row.shop_says}”`}{row.order_number && ` Order number ${row.order_number}.`}</div></td>
      </tr>)}</tbody>
    </table></div>}
    {now && open === 'card' && <CardForm state={now} busy={busy} problem={error} onClose={() => setOpen('')} onSave={stored => change('card', { ...stored }, `The card ending ${stored.last4} is saved, encrypted with your passkey.`)} />}
    {now && open === 'browser' && <BrowserForm state={now} busy={busy} problem={error} onClose={() => setOpen('')} onSave={body => change('browser', body, 'The browser is saved.')} />}
    {now?.card && open === 'remove' && <Dialog title="Remove the card?" titleId="remove-card-title" onClose={() => setOpen('')} busy={busy}>
      <p style={{ marginBottom: 16 }}>GBrain deletes the card ending {now.card.last4}. Receipts stay. You can delete its passkey in your phone’s passwords app.</p>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}><button type="button" className="btn btn-secondary" data-autofocus onClick={() => setOpen('')}>Keep it</button>
        <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void change('card/remove', {}, 'The card is removed.')}>Remove</button></div>
    </Dialog>}
  </section>;
}

const Problem = ({ text }: { text: string }) => text ? <p role="alert" style={{ color: 'var(--error)', marginBottom: 12 }}>{text}</p> : null;

/** What is typed here stays in this component until it is encrypted, and is gone when the window closes or the page is left. */
function CardForm({ state, busy, problem, onClose, onSave }: { state: PaymentState; busy: boolean; problem: string; onClose: () => void; onSave: (stored: Awaited<ReturnType<typeof protectCard>>) => Promise<void> }) {
  const [typed, setTyped] = useState({ number: '', exp: '', name: '', zip: '' });
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  useEffect(() => { window.addEventListener('pagehide', onClose); return () => window.removeEventListener('pagehide', onClose); }, [onClose]);
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setError(''); setWorking(true);
    try { const stored = await protectCard(readCard(typed), state.new_salt); setTyped({ number: '', exp: '', name: '', zip: '' }); await onSave(stored); } catch (cause) { setError(passkeyProblem(cause)); }
    setWorking(false);
  };
  const field = (key: keyof typeof typed, label: string, placeholder: string, numeric = false) => <>
    <label htmlFor={`card-${key}`}>{label}</label>
    <input id={`card-${key}`} value={typed[key]} placeholder={placeholder} disabled={working || busy} autoComplete="off" spellCheck={false} {...(numeric ? { inputMode: 'numeric' as const } : {})} {...(key === 'number' ? { 'data-autofocus': true } : {})} maxLength={64} onChange={event => setTyped({ ...typed, [key]: event.target.value })} style={{ marginBottom: 14, fontSize: 16 }} />
  </>;
  return <Dialog title="Add a card" titleId="card-title" onClose={onClose} busy={working || busy}>
    {!canUsePasskeys() ? <p>This browser can’t make a passkey. Open this page over https in Safari on your phone.</p> : <form onSubmit={submit} autoComplete="off">
      <p style={{ marginBottom: 12 }}>Use a card with its own low limit or a virtual card, not your main one. The limit is what protects you if something goes wrong.</p>
      {!onPhone() && <p style={{ marginBottom: 12, color: 'var(--error)' }}>Do this on your phone. A passkey made on a computer where your agent works could be within its reach.</p>}
      {field('number', 'Card number', '1234 5678 9012 3456', true)}
      {field('exp', 'Expiry date', 'MM/YY', true)}
      {field('name', 'Name on the card', '')}
      {field('zip', 'Billing ZIP or postal code (optional)', '')}
      <p className="grant-help">Next, your phone asks for a passkey. It encrypts the card, so GBrain can’t read it. The 3-digit code is never saved. You type it with each payment.</p>
      <Problem text={error || problem} />
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}><button type="button" className="btn btn-secondary" disabled={working || busy} onClick={onClose}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={working || busy || !typed.number || !typed.exp || !typed.name.trim()}>{working || busy ? 'Saving…' : 'Save with a passkey'}</button></div>
    </form>}
  </Dialog>;
}

function BrowserForm({ state, busy, problem, onClose, onSave }: { state: PaymentState; busy: boolean; problem: string; onClose: () => void; onSave: (body: Record<string, unknown>) => Promise<void> }) {
  const [url, setUrl] = useState(state.browser.url ?? '');
  const [token, setToken] = useState('');
  return <Dialog title="The browser that pays" titleId="browser-title" onClose={onClose} busy={busy}>
    <form autoComplete="off" onSubmit={event => { event.preventDefault(); void onSave({ url: url.trim(), ...(token.trim() ? { token: token.trim() } : {}) }); }}>
      <p style={{ marginBottom: 14 }}>The address of Aside’s MCP server on the computer where you shop, over your private network. Not Aside’s own remote connection, which isn’t encrypted end to end.</p>
      <label htmlFor="browser-url">Address</label>
      <input id="browser-url" data-autofocus value={url} disabled={busy} placeholder="https://my-mac.example.ts.net/mcp" autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={event => setUrl(event.target.value)} style={{ marginBottom: 14 }} />
      <label htmlFor="browser-token">Token{state.browser.token_saved ? ' (saved, leave empty to keep it)' : ' (if it needs one)'}</label>
      <input id="browser-token" type="password" value={token} disabled={busy} autoComplete="new-password" spellCheck={false} onChange={event => setToken(event.target.value)} style={{ marginBottom: 14 }} />
      <Problem text={problem} />
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}><button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" className="btn btn-primary" disabled={busy || !url.trim()}>Save</button></div>
    </form>
  </Dialog>;
}
