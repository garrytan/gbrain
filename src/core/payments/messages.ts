/** What the owner and his agent are told. One sentence per code, and never a text from a web page. */
import type { Purchase } from './store.ts';

const NOTHING = 'Nothing was paid.';
const WHY: Record<string, string> = {
  payments_off: 'Card payments are switched off on the Credentials page.',
  no_card: 'No card is saved yet. Add one on the Credentials page.',
  browser_not_set: 'GBrain has no browser for payments yet. Set it up on the Credentials page.',
  browser_offline: 'GBrain could not reach the Aside browser. Is the computer on, and is Aside open?',
  browser_restarted: 'The browser was restarted in the meantime. Ask for the purchase again.',
  browser_failed: 'The browser did not answer in a way GBrain understands.',
  page_not_readable: 'The checkout page did not open.',
  no_card_form: 'The checkout has no card form by Stripe or Shopify that GBrain can fill. The page may need an address first.',
  more_than_one_card_form: 'The checkout has more than one card form.',
  card_fields_not_protected: 'The card form of this shop isn’t one by Stripe or Shopify, so GBrain doesn’t fill it.',
  no_pay_button: 'The button that pays is not on the checkout.',
  more_than_one_pay_button: 'The checkout has more than one button with that name.',
  no_total: 'The checkout shows no total in this currency that GBrain can read for certain.',
  other_total: 'The checkout shows another total than the one asked for.',
  changed_shop: 'The checkout led to another address after your yes.',
  changed_total: 'The total changed after your yes.',
  changed_card_form: 'The card form changed after your yes.',
  changed_button: 'The button that pays changed after your yes.',
  changed_page: 'The checkout changed after your yes, for example the cart or the address.',
  button_not_ready: 'The button that pays could not be pressed.',
  fill_failed: 'The card form did not take the card.',
  card_not_readable: 'The card could not be opened for this purchase.',
  card_not_valid: 'The card is not valid any more, or its code has the wrong length.',
  too_late: 'The time for this yes was over.',
  already_used: 'This yes was used already. One yes pays once.',
  stopped_before_paying: 'GBrain was stopped after your yes, before it started to pay.',
  yes_not_valid: 'That was not a valid yes for this purchase.',
};

export function explain(code: string): string { return WHY[code] ?? 'It did not work.'; }

/** One or two plain sentences on where a purchase stands. */
export function tell(purchase: Pick<Purchase, 'status' | 'code'>): string {
  switch (purchase.status) {
    case 'requested': return purchase.code ? `${explain(purchase.code)} ${NOTHING}` : 'Waiting for the owner to open the link and say yes. Nothing is paid yet.';
    case 'opening': return 'GBrain is opening the checkout. Nothing is paid yet.';
    case 'ready': return 'The checkout is open and waits for the owner’s yes. Nothing is paid yet.';
    case 'paying': return 'Being paid now. Don’t start it again.';
    case 'paid': return 'Paid: the shop shows the order with this total. The bank statement has the last word.';
    case 'bank': return 'The shop opened another window after paying, usually the bank asking for a code. It is open in Aside on the computer. The owner finishes it there. Don’t start it again.';
    case 'unknown': return purchase.code === 'checkout_still_open'
      ? 'Not sure. The shop still shows the checkout, so it probably wasn’t paid. Look for an order email or in the bank’s app before trying again.'
      : 'Not sure whether it was paid. Look for an order email or in the bank’s app before trying again.';
    case 'refused': return `${explain(purchase.code ?? '')} ${NOTHING}`;
    case 'declined': return `The owner said no. ${NOTHING}`;
    case 'expired': return `Nobody opened the link in time. ${NOTHING}`;
  }
}
