import { StrictMode, useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { PurchaseSnapshot } from '../../src/core/payments/shared.ts';
import { approve, canUsePasskeys, passkeyProblem, type StoredCard } from './lib/card';
import './index.css';
import './pay.css';

interface Receipt { id: string; status: string; message: string; shop: string; item: string; total: string; found_total: string | null; shop_says: string | null; order_number: string | null; card_last4: string | null; requested_at: string; changed_at: string; pictures: ('before' | 'after')[] }
interface Purchase extends Receipt { code: string | null; first_time: boolean; unclear: Receipt[]; unclear_elsewhere: boolean; snapshot?: PurchaseSnapshot; notes?: string[]; card?: StoredCard }

const base = window.location.pathname.replace(/\/+$/, '');
async function ask(path: string, body?: unknown): Promise<Purchase> {
  const response = await fetch(`${base}/${path}`, body === undefined ? { credentials: 'omit' } : { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await response.json().catch(() => null) as (Purchase & { message?: string; detail?: string }) | null;
  if (!response.ok || !answer) throw new Error(answer?.message ?? answer?.detail ?? 'GBrain did not answer. Try again.');
  return answer;
}
const host = (shop: string) => new URL(shop).host;
const receivers = ({ shop, card_goes_to }: PurchaseSnapshot) => card_goes_to.map(origin => origin === shop ? 'this shop' : host(origin)).join(' and ');
const TITLES: Record<string, string> = { paying: 'Paying…', confirmed: 'Order confirmed', bank: 'Another page opened', unknown: 'Not sure', refused: 'Not paid', declined: 'Not paid', expired: 'Too late' };

function Pay() {
  const [purchase, setPurchase] = useState<Purchase>();
  const [error, setError] = useState('');
  const [cvc, setCvc] = useState('');
  const [busy, setBusy] = useState<'' | 'opening' | 'yes' | 'no' | 'look'>('');
  const [left, setLeft] = useState(0);
  /** The yes is on its way, or got lost on it. Only GBrain knows then whether it pays. */
  const [sent, setSent] = useState(false);
  const started = useRef(false);

  const run = async (what: typeof busy, call: () => Promise<Purchase>) => {
    setBusy(what); setError('');
    try { setPurchase(await call()); } catch (cause) { setError(passkeyProblem(cause)); }
    setBusy('');
  };
  const open = () => run('opening', () => ask('open', {}));
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (!canUsePasskeys()) { void run('', () => ask('state')); return; }
    void open();
  }, []);

  const lost = sent && busy === '', waiting = lost || purchase?.status === 'paying' || purchase?.status === 'opening';
  useEffect(() => {
    if (!waiting) return;
    const tick = setInterval(() => { void ask('state').then(now => { setPurchase(now); setSent(false); if (now.status !== 'ready') setError(''); }, () => undefined); }, 1500);
    return () => clearInterval(tick);
  }, [waiting]);
  const until = purchase?.snapshot?.expires_at;
  useEffect(() => {
    if (!until) return;
    const count = () => setLeft(Math.max(0, Math.ceil((Date.parse(until) - Date.now()) / 1000)));
    count();
    const tick = setInterval(count, 1000);
    return () => clearInterval(tick);
  }, [until]);

  const pay = (event: FormEvent) => {
    event.preventDefault();
    if (!purchase?.snapshot || !purchase.card) return;
    const { snapshot, card } = purchase, code = cvc;
    void run('yes', async () => { const yes = await approve(snapshot, card, code); setCvc(''); setSent(true); const now = await ask('approve', yes); setSent(false); return now; });
  };

  if (!purchase) return <main className="pay">{error ? <><h1>Payment</h1><p role="alert" className="pay-problem">{error}</p><button type="button" className="btn btn-secondary" onClick={() => void open()}>Try again</button></>
    : <p role="status" className="pay-wait"><span className="pay-spin" aria-hidden="true" />GBrain is opening the checkout on your computer…</p>}</main>;

  const { status } = purchase, ready = status === 'ready' && purchase.snapshot && purchase.card;
  return <main className="pay">
    <h1>{ready ? 'Pay this?' : TITLES[status] ?? 'Payment'}</h1>
    <dl className="pay-facts">
      <div><dt>Shop</dt><dd>{host(purchase.shop)}</dd></div>
      <div><dt>Total</dt><dd className="pay-total">{purchase.total}</dd></div>
      <div><dt>For</dt><dd>{purchase.item}<small>as your agent describes it</small></dd></div>
      {purchase.card_last4 && <div><dt>Card</dt><dd>ending {purchase.card_last4}</dd></div>}
      {ready && <div><dt>Goes to</dt><dd>{receivers(purchase.snapshot!)}<small>gets the card number</small></dd></div>}
    </dl>
    {ready && purchase.first_time && <p className="pay-note">This agent hasn’t paid at this shop before.</p>}
    {!['confirmed', 'paying'].includes(status) && purchase.unclear.map(entry => <p key={entry.id} className="pay-problem">An earlier payment here has no clear end: {entry.total} for {entry.item}. Check it first, or you may pay twice.</p>)}
    {!['confirmed', 'paying'].includes(status) && purchase.unclear_elsewhere && <p className="pay-problem">A payment here that another agent asked for has no clear end. Look at the receipts on the Credentials page first, or you may pay twice.</p>}
    {!canUsePasskeys() && ['requested', 'ready'].includes(status) && <>
      <p>This browser can’t use passkeys. Open the page in Safari to go on.</p>
      <a className="btn btn-primary pay-wide" href={`x-safari-${window.location.href}`}>Open in Safari</a>
    </>}
    {ready && purchase.notes?.map(note => <p key={note} className="pay-problem">{note}</p>)}
    {ready && <Picture which="before" alt="The checkout as GBrain sees it now" stamp={purchase.snapshot!.expires_at} />}
    {lost && <p role="status"><span className="pay-spin" aria-hidden="true" />Asking GBrain whether your yes arrived…</p>}
    {ready && !lost && canUsePasskeys() && (left > 0 ? <form onSubmit={pay} autoComplete="off">
      <label htmlFor="cvc">3-digit code on the back of the card ending {purchase.card!.last4}</label>
      <input id="cvc" inputMode="numeric" autoComplete="off" maxLength={4} value={cvc} disabled={busy !== ''} aria-describedby="cvc-amex" onChange={event => setCvc(event.target.value.replace(/\D/g, ''))} />
      <p id="cvc-amex" className="grant-help">American Express: the 4 digits on the front.</p>
      <button type="submit" className="btn btn-primary pay-wide" disabled={busy !== '' || cvc.length < 3}>{busy === 'yes' ? 'Confirm on your phone…' : `Pay ${purchase.total}`}</button>
      <button type="button" className="btn btn-secondary pay-wide" disabled={busy !== ''} onClick={() => void run('no', () => ask('decline', {}))}>No, don’t pay</button>
      <p className="grant-help">Your yes pays once, only here and only this total. It runs out in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}.</p>
    </form> : <><p>The time for this yes is over.</p><button type="button" className="btn btn-primary pay-wide" disabled={busy !== ''} onClick={() => void open()}>{busy === 'opening' ? 'Opening…' : 'Look at the checkout again'}</button></>)}
    {!ready && <p role="status">{waiting && <span className="pay-spin" aria-hidden="true" />}{purchase.message}{purchase.found_total && ` The highest amount on it is ${purchase.found_total}.`}</p>}
    {status === 'confirmed' && (purchase.shop_says || purchase.order_number) && <figure className="pay-says"><figcaption>What the shop’s page says</figcaption>{purchase.shop_says && <blockquote>{purchase.shop_says}</blockquote>}{purchase.order_number && <p>Order number {purchase.order_number}</p>}</figure>}
    {status === 'unknown' && <ShopSays />}
    {status === 'requested' && canUsePasskeys() && <button type="button" className="btn btn-primary pay-wide" disabled={busy !== ''} onClick={() => void open()}>{busy === 'opening' ? 'Opening…' : 'Try again'}</button>}
    {(status === 'bank' || status === 'unknown' && purchase.code !== 'shop_refused') && <button type="button" className="btn btn-primary pay-wide" disabled={busy !== ''} onClick={() => void run('look', () => ask('look', {}))}>{busy === 'look' ? 'Looking…' : 'Look for the order again'}</button>}
    {error && <p role="alert" className="pay-problem">{error}</p>}
    {!ready && purchase.pictures.includes('after') && <Picture which="after" alt="The checkout when GBrain stopped" stamp={purchase.changed_at} />}
  </main>;
}

function Picture({ which, alt, stamp = '' }: { which: 'before' | 'after'; alt: string; stamp?: string }) {
  const src = `${base}/picture/${which}${stamp ? `?at=${encodeURIComponent(stamp)}` : ''}`;
  const [missing, setMissing] = useState(false);
  if (missing) return <p className="pay-note">No picture of the checkout: only the browser in which you saved the card shows it.</p>;
  return <figure className="pay-picture"><a href={src}><img src={src} alt={alt} onError={() => setMissing(true)} /></a><figcaption>{alt}</figcaption></figure>;
}

/** Only the browser in which the card was saved gets this text, as with the pictures. */
function ShopSays() {
  const [text, setText] = useState('');
  useEffect(() => { void fetch(`${base}/shop-says`).then(async response => { if (response.ok) setText(await response.text()); }, () => undefined); }, []);
  return text ? <figure className="pay-says"><figcaption>What the shop’s page says</figcaption><blockquote>{text}</blockquote></figure> : null;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Pay /></StrictMode>);
