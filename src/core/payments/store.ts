/**
 * The files of card payments, under `~/.gbrain/payments`. The card in there is encrypted with a key that only the
 * owner's passkey produces, so no process on this computer can open it. A purchase's file is its state and its receipt
 * at once, so the two can't tell different stories.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync, mkdirPrivate } from '../atomic-write.ts';
import { gbrainPath } from '../config.ts';
import type { PurchaseSnapshot } from './shared.ts';

export interface SavedCard {
  version: 1; last4: string; credential_id: string; public_key: string; origin: string; prf_salt: string; iv: string; data: string; saved_at: string;
  /** The SHA-256 of a cookie in the browser that saved the card. Only that browser sees the pictures and the shop's own words. */
  viewer_sha256: string;
}
export interface PaymentSettings { version: 1; enabled: boolean; browser_url: string | null }
/** `requested` waits for the owner, `paying` has used his yes up. Everything after that is an end, except `bank` and `unknown`, which can still turn into `confirmed`: the shop's page says that the order is there, and nobody but the bank knows about the money. */
export type PurchaseStatus = 'requested' | 'opening' | 'ready' | 'paying' | 'confirmed' | 'bank' | 'unknown' | 'refused' | 'declined' | 'expired';
export interface Purchase {
  version: 1; id: string; status: PurchaseStatus; code: string | null; url: string; item: string; amount_minor: number; currency: string; pay_button: string;
  /** The button that leads from the card form to `pay_button`, and the choice that brings the card form up. Null when the checkout needs neither. */
  next_button: string | null; card_choice: string | null;
  requested_by: string; requested_at: string; changed_at: string; snapshot: PurchaseSnapshot | null; card_last4: string | null; approved_at: string | null;
  /** What the page showed instead, when it differs from the request. */
  found_minor: number | null;
  /** With `confirmed`: the sentence on the shop's page that says so, and the shop's number for the order. Texts from a web page. */
  shop_says: string | null; order_number: string | null;
}

/** How long the owner has to open the link, and then to say yes to what he sees. */
export const REQUEST_HOURS = 24;
export const APPROVAL_MINUTES = 10;
const PURCHASE_ID = /^[A-Za-z0-9_-]{22}$/;

export class PaymentFiles {
  constructor(readonly dir: string = gbrainPath('payments'), readonly now: () => number = Date.now) {}

  private read<T>(file: string): T | null {
    const path = join(this.dir, file);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : null;
  }
  private write(file: string, value: unknown): void {
    mkdirPrivate(this.dir);
    atomicWriteFileSync(join(this.dir, file), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  }

  card(): SavedCard | null { return this.read<SavedCard>('card.json'); }
  saveCard(card: SavedCard): void { this.write('card.json', card); }
  removeCard(): void { rmSync(join(this.dir, 'card.json'), { force: true }); }
  settings(): PaymentSettings { return this.read<PaymentSettings>('settings.json') ?? { version: 1, enabled: true, browser_url: null }; }
  saveSettings(settings: PaymentSettings): void { this.write('settings.json', settings); }

  private folder(id: string): string {
    if (!PURCHASE_ID.test(id)) throw new Error('Not a purchase id');
    return join(this.dir, 'purchases', id);
  }

  create(request: Pick<Purchase, 'url' | 'item' | 'amount_minor' | 'currency' | 'pay_button' | 'next_button' | 'card_choice' | 'requested_by'>): Purchase {
    const at = new Date(this.now()).toISOString();
    const purchase: Purchase = { version: 1, id: randomBytes(16).toString('base64url'), status: 'requested', code: null, ...request, requested_at: at, changed_at: at, snapshot: null, card_last4: null, approved_at: null, found_minor: null, shop_says: null, order_number: null };
    mkdirPrivate(this.folder(purchase.id), this.dir);
    this.save(purchase);
    return purchase;
  }
  save(purchase: Purchase): void {
    atomicWriteFileSync(join(this.folder(purchase.id), 'purchase.json'), `${JSON.stringify(purchase, null, 2)}\n`, { mode: 0o600 });
  }
  change(id: string, next: Partial<Purchase>): Purchase {
    const now = this.purchase(id);
    if (!now) throw new Error('No such purchase');
    const changed = { ...now, ...next, changed_at: new Date(this.now()).toISOString() };
    this.save(changed);
    return changed;
  }

  /** As it stands now: a request nobody opened runs out, and a payment that was cut off is not known to be over. */
  purchase(id: string): Purchase | null {
    if (!PURCHASE_ID.test(id)) return null;
    const saved = this.read<Purchase>(join('purchases', id, 'purchase.json'));
    if (!saved) return null;
    // GBrain stopped after the yes was used up and before it wrote down that it pays. The card is only sent after that.
    if (['requested', 'opening', 'ready'].includes(saved.status) && this.claimed(id)) {
      return this.now() - statSync(join(this.folder(id), 'yes-used')).mtimeMs > 60_000 ? { ...saved, status: 'refused', code: 'stopped_before_paying' } : { ...saved, status: 'paying' };
    }
    const age = this.now() - Date.parse(saved.changed_at);
    if (saved.status === 'paying' && age > 4 * 60_000) return { ...saved, status: 'unknown', code: 'interrupted' };
    if (saved.status === 'opening' && age > 3 * 60_000) return { ...saved, status: 'requested', code: 'interrupted' };
    if (['requested', 'opening', 'ready'].includes(saved.status) && this.now() - Date.parse(saved.requested_at) > REQUEST_HOURS * 3_600_000) return { ...saved, status: 'expired' };
    return saved;
  }
  purchases(): Purchase[] {
    const dir = join(this.dir, 'purchases');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).map(id => this.purchase(id)).filter(entry => entry !== null).sort((a, b) => b.requested_at.localeCompare(a.requested_at));
  }

  /** Uses the owner's yes up. The operating system lets exactly one caller create the file, whoever else tries at the same time. */
  claim(id: string): boolean {
    let file: number;
    try { file = openSync(join(this.folder(id), 'yes-used'), 'wx', 0o600); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    try { fsyncSync(file); } finally { closeSync(file); }
    return true;
  }
  claimed(id: string): boolean { return existsSync(join(this.folder(id), 'yes-used')); }

  savePicture(id: string, which: 'before' | 'after', image: Buffer): void { atomicWriteFileSync(join(this.folder(id), `${which}.img`), image as never, { mode: 0o600 }); }
  /** The shop's own words after a payment with an unclear end. It can be a whole page, so it stays out of `purchase.json`, which the agent hears about. */
  saveShopSays(id: string, text: string): void { atomicWriteFileSync(join(this.folder(id), 'shop-says.txt'), text, { mode: 0o600 }); }
  shopSays(id: string): string | null {
    const path = join(this.folder(id), 'shop-says.txt');
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  }
  picture(id: string, which: 'before' | 'after'): Buffer | null {
    const path = join(this.folder(id), `${which}.img`);
    return existsSync(path) ? readFileSync(path) : null;
  }
}
