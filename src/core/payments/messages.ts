/** What the owner and his agent are told. One sentence per code. What a shop says is never in here: it stands beside it as a quote. */
import type { TotalNote } from './shared.ts';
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
  no_card_form: 'GBrain found no field for a card number on the checkout. The page may need an address first, or a choice such as “Credit card”.',
  no_date_field: 'GBrain found no field for the card’s expiry date.',
  no_pay_button: 'The button that pays is not on the checkout.',
  more_than_one_pay_button: 'More than one button on the checkout fits that name. The agent has to name its full text.',
  next_not_needed: 'The button that pays is already on the page with the card form, so no other one comes before it. The agent has to ask again without next_button.',
  no_total: 'The checkout shows no total in this currency.',
  other_total: 'The checkout doesn’t show the total that was asked for.',
  changed_shop: 'The checkout led to another address after your yes.',
  changed_total: 'The total changed after your yes.',
  changed_card_form: 'After your yes, the card would have gone to someone else than the page told you.',
  changed_filled: 'Something filled in at the checkout changed after your yes, such as the address or the quantity.',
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

/** What the owner should look at before he says yes. None of it stops the purchase. */
export const NOTE: Record<TotalNote, string> = {
  unclear_amount: 'The shop doesn’t write clearly which currency this is, or how much. Look at the picture.',
  higher_amounts: 'The page also shows higher amounts, and the button doesn’t say what it charges. Check in the picture that this is the full total.',
  other_currency: 'The page also shows amounts in another currency. Check in the picture which one is charged.',
};

/** One or two plain sentences on where a purchase stands. */
export function tell(purchase: Pick<Purchase, 'status' | 'code'>): string {
  switch (purchase.status) {
    case 'requested': return purchase.code ? `${explain(purchase.code)} ${NOTHING}` : 'Waiting for the owner to open the link and say yes. Nothing is paid yet.';
    case 'opening': return 'GBrain is opening the checkout. Nothing is paid yet.';
    case 'ready': return 'The checkout is open and waits for the owner’s yes. Nothing is paid yet.';
    case 'paying': return 'Being paid now. Don’t start it again.';
    case 'confirmed': return 'The shop confirmed the order on a page with this total. That is the shop’s word, not proof that the money was taken: only its email or the bank shows that.';
    case 'bank': return 'The shop opened another page after paying. Usually the bank wants a code there, and sometimes it is already the shop’s thank-you page. It is open in Aside on the computer and has to be finished there. Don’t start it again.';
    case 'unknown': return purchase.code === 'shop_refused'
      ? 'Not sure. The shop says that the payment was refused or didn’t go through. Look for an order email or in the bank’s app before trying again.'
      : purchase.code === 'checkout_still_open'
      ? 'Not sure. The shop still shows the checkout. That can mean it wasn’t paid, but some shops stay there after a payment too. Look for an order email or in the bank’s app before trying again.'
      : 'Not sure whether it was paid. Look for an order email or in the bank’s app before trying again.';
    case 'refused': return `${explain(purchase.code ?? '')} ${NOTHING}`;
    case 'declined': return `The owner said no. ${NOTHING}`;
    case 'expired': return `Nobody opened the link in time. ${NOTHING}`;
  }
}
