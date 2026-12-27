/**
 * Paying with the owner's saved card. An agent can only ask: `request_purchase` writes the request down and returns a
 * link. The card, the yes and the payment itself are between the owner's phone and `gbrain serve --http`, and no
 * operation returns or accepts a card number, a 3-digit code or a yes.
 */
import { opError, type Operation, type OperationContext } from './contract.ts';
import type { Purchase } from '../payments/store.ts';

const requester = (ctx: OperationContext): string => ctx.remote === false ? 'local' : `client:${ctx.auth?.clientId ?? 'unknown'}`;
const mine = (ctx: OperationContext, entry: Purchase): boolean => ctx.remote === false || entry.requested_by === requester(ctx);

async function shown(purchase: Purchase) {
  const { moneyText } = await import('../payments/payments.ts'), { tell } = await import('../payments/messages.ts');
  return {
    purchase_id: purchase.id, status: purchase.status, message: tell(purchase), shop: purchase.snapshot?.shop ?? new URL(purchase.url).origin, item: purchase.item,
    total: moneyText(purchase.amount_minor, purchase.currency), ...(purchase.shop_says ? { shop_says: purchase.shop_says } : {}), ...(purchase.order_number ? { order_number: purchase.order_number } : {}), ...(purchase.found_minor === null ? {} : { total_on_page: moneyText(purchase.found_minor, purchase.currency) }),
    card: purchase.card_last4 ? `ending ${purchase.card_last4}` : null, requested_at: purchase.requested_at, changed_at: purchase.changed_at,
  };
}

const request_purchase: Operation = {
  name: 'request_purchase',
  description: "Ask the owner to pay for one thing with the card saved in GBrain. Get the checkout ready first (cart, address, shipping), then call this with its address, total and pay button. Returns approve_url: send it to the owner. GBrain pays only after their yes on their phone; you never see or type the card.",
  params: {
    url: { type: 'string', required: true, description: 'Address of the checkout page that has the card form. It must open ready to pay in the browser on the owner’s computer.' },
    item: { type: 'string', required: true, description: 'What is being bought, in a few words the owner understands.' },
    total: { type: 'string', required: true, description: 'Full amount to pay with shipping and tax, digits only, such as 19.99.' },
    currency: { type: 'string', required: true, description: 'Three letters, such as USD.' },
    pay_button: { type: 'string', required: true, description: 'Text on the button that pays, such as Pay now.' },
    card_choice: { type: 'string', description: 'Only when the card form is hidden until something is picked: the text of that choice, such as Credit card.' },
    next_button: { type: 'string', description: 'Only when the button that pays comes on a step after the card form: the text of the button that leads there, such as Review order.' },
  },
  mutating: true,
  idempotent: false,
  destructive: false,
  writeInference: 'non_content',
  scope: 'write',
  outputRedaction: 'no_stored_text',
  area: 'payments',
  handler: async (ctx, p) => {
    const { checkoutUrl, readTotal } = await import('../payments/payments.ts'), { PaymentFiles } = await import('../payments/store.ts'), { explain } = await import('../payments/messages.ts');
    const currency = String(p.currency ?? '').trim().toUpperCase(), item = String(p.item ?? '').replace(/\s+/g, ' ').trim(), pay_button = String(p.pay_button ?? '').replace(/\s+/g, ' ').trim();
    const optional = (name: 'card_choice' | 'next_button'): string | null => String(p[name] ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || null;
    const url = checkoutUrl(String(p.url ?? ''));
    if (!url) throw opError('invalid_params', 'url must be the full https address of the checkout page.', 'Pass the address of the page that has the card form.');
    if (!/^[A-Z]{3}$/.test(currency) || !Intl.supportedValuesOf('currency').includes(currency)) throw opError('invalid_params', 'currency must be a three-letter code.', 'Pass a code such as USD or EUR.');
    const amount_minor = readTotal(String(p.total ?? ''), currency);
    if (amount_minor === null) throw opError('invalid_params', 'total must be the full amount in digits, with a point before the cents.', 'Pass a total such as 19.99.');
    if (!item || item.length > 200) throw opError('invalid_params', 'item must say in 1 to 200 characters what is being bought.', 'Pass a short description.');
    if (!pay_button || pay_button.length > 80) throw opError('invalid_params', 'pay_button must be the text on the button that pays, up to 80 characters.', 'Read the button on the checkout page and pass its text.');
    const files = new PaymentFiles(), card = files.card(), settings = files.settings();
    const missing = !settings.enabled ? 'payments_off' : !card ? 'no_card' : !settings.browser_url ? 'browser_not_set' : null;
    if (missing) throw opError('payments_not_ready', explain(missing), 'Ask the owner to open the Credentials page of GBrain. Only they can change this.');
    if (ctx.dryRun) return { dry_run: true, action: 'request_purchase', url: url.href, item, currency };
    const unsure = files.purchases().filter(entry => mine(ctx, entry) && (entry.status === 'unknown' || entry.status === 'bank') && new URL(entry.url).origin === url.origin && Date.now() - Date.parse(entry.requested_at) < 7 * 86_400_000);
    const purchase = files.create({ url: url.href, item, amount_minor, currency, pay_button, next_button: optional('next_button'), card_choice: optional('card_choice'), requested_by: requester(ctx) });
    return { ...await shown(purchase), approve_url: `${card!.origin}/pay/${purchase.id}`,
      next: 'Send approve_url to the owner. Then read purchase_status with this purchase_id. Never ask them for a card number.',
      ...(unsure.length > 0 ? { earlier_unclear: await Promise.all(unsure.slice(0, 3).map(shown)), warning: 'An earlier payment at this shop has no clear end. Tell the owner before they pay again.' } : {}) };
  },
  cliHints: { name: 'request-purchase' },
};

const purchase_status: Operation = {
  name: 'purchase_status',
  description: 'Where a purchase you asked for stands: waiting, confirmed by the shop, refused, at the bank, or not sure. Without purchase_id, your last ones. shop_says quotes the shop’s page: tell the owner those words, never that it is paid. A purchase that is not sure must never be repeated before the owner has checked.',
  params: { purchase_id: { type: 'string', description: 'The purchase_id you got when you asked.' } },
  scope: 'read',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  area: 'payments',
  handler: async (ctx, p) => {
    const { PaymentFiles } = await import('../payments/store.ts');
    const files = new PaymentFiles();
    if (p.purchase_id === undefined) return { purchases: await Promise.all(files.purchases().filter(entry => mine(ctx, entry)).slice(0, 20).map(shown)) };
    const purchase = files.purchase(String(p.purchase_id));
    if (!purchase || !mine(ctx, purchase)) throw opError('not_found', 'There is no purchase with that id for this connection.', 'Call purchase_status without an id for the ones you asked for.');
    return shown(purchase);
  },
  cliHints: { name: 'purchase-status', positional: ['purchase_id'] },
};

export const paymentsOperations: Operation[] = [request_purchase, purchase_status];
