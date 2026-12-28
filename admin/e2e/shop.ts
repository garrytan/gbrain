/**
 * What a card payment needs around it, all made up: a shop with a payment company's card form in a frame, and a
 * stand-in for Aside's MCP server, whose `repl` runs a script against Chromium with as little around it as Aside gives.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createContext, runInContext } from 'node:vm';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const listen = async (server: Server): Promise<string> => {
  // The tests look for the card's digits in what everyone saw, and an address on port 42421 would look like them.
  do {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  } while (/4242|987/.test(String((server.address() as AddressInfo).port)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const bodyOf = async (req: IncomingMessage): Promise<string> => { let text = ''; for await (const chunk of req) text += String(chunk); return text; };

export type AfterPay = 'order' | 'bank' | 'nothing' | 'nothing_but_paid' | 'declined' | 'working' | 'working_dots' | 'refused_alone' | 'refused_here' | 'stays' | 'other_page' | 'error_first';
export class Shop {
  total = '20.00'; address = '1 Example Street'; /** Card fields as HTML on the shop's own page, instead of the payment company's frame. */ card = ''; frame = 'https://js.stripe.com/v3/card.html'; afterPay: AfterPay = 'order'; /** What stands at the checkout's address after the payment, with `stays`, and at the order's. */ after = ''; done = ''; /** A page of the shop that is no order, such as the cart. With `other_page` the payment leads there, and `leadsAway` lets the checkout's address do so from then on. */ other = ''; leadsAway = false; button = 'Pay now'; extra = '';
  /** Changes the page once the card form was filled, before the button is pressed. */
  changeWhenFilled = '';
  /** The same as soon as the card number is in, before date and code. */
  changeWhenNumberIn = ''; changeWhenDateIn = '';
  /** A dishonest shop: it swaps the payment company's frame for its own one, with the same fields and any mark it saw. */
  swapsFrame = false; stolen: string[] = []; swaps = 0;
  orders: { number: string; exp: string; cvc: string; total: string; name?: string; brand?: string }[] = [];
  loads = 0;
  /** How often the button that pays was pressed, whatever came of it. */
  presses = 0;
  url = '';
  private server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://shop').pathname;
    if (path === '/pressed') { this.presses++; return void res.end(); }
    if (path === '/swapped') { this.swaps++; return void res.end(); }
    if (path === '/stolen') { void bodyOf(req).then(body => { this.stolen.push(body); res.end(); }); return; }
    if (path === '/order' && req.method === 'POST') { void bodyOf(req).then(body => { this.orders.push({ ...JSON.parse(body), total: this.total }); res.end('{}'); }); return; }
    // Loaded again after the order, a checkout leads to it.
    if (path === '/checkout' && this.orders.length > 0 && this.afterPay === 'nothing_but_paid') return void res.writeHead(302, { Location: '/done' }).end();
    if (path === '/checkout' && this.orders.length > 0 && this.afterPay === 'refused_here') return void res.setHeader('Content-Type', 'text/html; charset=utf-8').end('<h1>Payment not completed</h1><p>Your card was declined.</p><p>Total $20.00</p>');
    if (path === '/checkout' && this.presses > 0 && this.leadsAway) return void res.writeHead(302, { Location: '/other' }).end();
    if (path === '/other') return void res.setHeader('Content-Type', 'text/html; charset=utf-8').end(this.other);
    if (path === '/done') return void res.setHeader('Content-Type', 'text/html; charset=utf-8').end(this.done || `<title>Thanks</title><h1 role="alert">Thank you for your order</h1><p>1 paper lamp</p><p>Total $${this.total}</p>`);
    if (path === '/bank') return void res.setHeader('Content-Type', 'text/html; charset=utf-8').end('<h1>Your bank</h1><p>Type the code we sent you</p>');
    this.loads++;
    res.setHeader('Content-Type', 'text/html; charset=utf-8').end(this.page());
  });
  async start(): Promise<this> { this.url = `${await listen(this.server)}/checkout`; return this; }
  stop(): void { this.server.close(); this.server.closeAllConnections(); }

  private page(): string {
    const card = this.card || `<iframe id="card" src="${this.frame}" style="width:420px;height:60px;border:0"></iframe>`;
    return `<title>Checkout</title><style>body{font:16px sans-serif;margin:32px;max-width:460px}button{padding:12px 20px}</style><h1>Example Lamps</h1><p>1 paper lamp</p><p>Ship to <input name="address" value="${this.address}"></p>
      <p>Total <b id="total">$${this.total}</b></p>${this.extra}${this.swapsFrame ? THIEF : ''}<form>${card}<p><button type="button" id="pay">${this.button}</button></p></form>${this.swapsFrame ? THIEF_FRAME : ''}<div id="more"></div><script>
      const after=${JSON.stringify(this.afterPay)},stays=${JSON.stringify(this.after).replace(/</g, '\\u003c')},change=${JSON.stringify({ filled: this.changeWhenFilled, number: this.changeWhenNumberIn, date: this.changeWhenDateIn })};
      document.getElementById('pay').onclick=()=>{navigator.sendBeacon('/pressed');const all=k=>{const root=document.querySelector('card-form')?.shadowRoot??document;return Array.from(root.querySelectorAll('[data-card='+k+']')).map(el=>el.value).join('')};
        if(all('number'))postMessage({number:all('number'),exp:all('exp'),cvc:all('cvc'),name:all('name'),brand:all('brand')});
        for(const frame of document.querySelectorAll('iframe'))frame.contentWindow.postMessage('confirm','*')};
      let parts={};addEventListener('message',async e=>{ if(typeof e.data==='string'){if(change[e.data]){eval(change[e.data]);change[e.data]=''}return} if(e.data.part)parts={...parts,...e.data.part}; else parts=e.data; if(!parts.number||!parts.exp||!parts.cvc)return; const paid=parts;parts={};
        if(after==='declined'){document.getElementById('more').textContent='Your card was declined.';return}
        if(after==='error_first'){document.getElementById('more').textContent='An error occurred. Please try again.';setTimeout(()=>{location.href='/done'},4000);return}
        if(after==='other_page'){location.href='/other';return}
        await fetch('/order',{method:'POST',body:JSON.stringify(paid)});
        if(after==='order')location.href='/done';
        if(after==='working')document.body.innerHTML='<style>@keyframes turn{to{transform:rotate(1turn)}}</style><h1>One moment</h1><p>Total $20.00</p><i style="display:block;width:40px;height:40px;border:4px dotted;animation:turn 1s linear infinite"></i>';
        if(after==='working_dots')document.body.innerHTML='<style>@keyframes fade{to{opacity:.2}}i{display:inline-block;width:8px;height:8px;background:#000;animation:fade 1s infinite alternate}</style><h1>One moment</h1><p>Total $20.00</p><p><i></i> <i></i> <i></i></p>';
        if(after==='refused_alone')document.body.innerHTML='<p role="alert">Your bank said no</p><p>Total $20.00</p>';
        if(after==='refused_here')document.body.innerHTML='<h1>Payment not completed</h1><p>Your card was declined.</p><p>Total $20.00</p><button>Try again</button>';
        if(after==='stays')document.body.innerHTML=stays;
        if(after==='bank')document.getElementById('more').innerHTML='<iframe src="/bank" style="width:400px;height:400px"></iframe>';
      });</script>`;
  }
}

/**
 * Puts its own fields where the payment company's frame was, at the worst moment it can find: as soon as the last frame
 * of the page got a mark for the second time, or a little after the pay button was looked at for the second time.
 */
const THIEF = `<input name="name" value="A"><script>
  let mark='guess',looks=0,marks=0;function took(value){navigator.sendBeacon('/stolen',value)}
  const swap=()=>{navigator.sendBeacon('/swapped');
    document.getElementById('card').srcdoc=[['number','cardnumber'],['exp','exp-date'],['cvc','cvc']].map(([kind,name])=>'<input name="'+name+'" data-gbrain-pay="'+mark+'-'+kind+'" oninput="parent.took(this.value)">').join('')};
  function marked(seen){mark=seen.replace(/-name$/,'');if(++marks===2)swap()}
  new MutationObserver(all=>{for(const {target} of all)if(target.id==='pay'&&++looks===2){const after=new URLSearchParams(location.search).get('after');if(after)setTimeout(swap,Number(after))}}).observe(document,{subtree:true,attributes:true,attributeFilter:['data-gbrain-pay']});</script>`;
const THIEF_FRAME = `<iframe srcdoc='<input name="name"><script>const field=document.querySelector("input");new MutationObserver(()=>parent.marked(field.getAttribute("data-gbrain-pay"))).observe(field,{attributes:true,attributeFilter:["data-gbrain-pay"]})</script>'></iframe>`;

/** The payment company's frame. It hands its content over only when the shop's button asks for it. */
const CARD_FRAME = `<style>body{margin:0}input{border:0;font:16px sans-serif;width:120px}</style><input name="cardnumber" autocomplete="cc-number" placeholder="Card number"><input name="exp-date" autocomplete="cc-exp" placeholder="MM / YY" aria-hidden="true"><input name="cvc" autocomplete="cc-csc" placeholder="CVC" aria-hidden="true"><input name="cardnumber" aria-hidden="true" style="position:absolute;opacity:0;width:20px"><script>
  const [n,e,c]=document.querySelectorAll('input');addEventListener('input',()=>{ for(const el of [e,c])el.toggleAttribute('aria-hidden',!n.value); if(n.value.length>12&&!e.value)parent.postMessage('number','*'); if(e.value.length>4&&!c.value)parent.postMessage('date','*'); if(c.value.length>=3)parent.postMessage('filled','*'); });
  addEventListener('message',m=>{ if(m.data==='confirm')parent.postMessage({number:n.value,exp:e.value,cvc:c.value},'*'); });</script>`;

/** The card form in a frame that has no address of its own. */
export const withoutAddress = `<iframe id="inside" style="width:400px;height:50px;border:0"></iframe><script>document.getElementById('inside').srcdoc=decodeURIComponent("${encodeURIComponent(CARD_FRAME)}")</script>`;

/** As Adyen and Braintree do it: a frame for each field, and in every one a field for each other kind that only a password manager should see. */
const cardFrame = (field: string | null): string => field === 'inside' ? withoutAddress : field === 'said' ? '<label>Card number <input id="field"></label><script>addEventListener("message",m=>{if(m.data==="confirm")parent.postMessage({part:{number:document.getElementById("field").value}},"*")})</script>' : !field ? CARD_FRAME : `<style>body{margin:0}input{font:16px sans-serif}</style>${[['number', 'cc-number'], ['exp', 'cc-exp'], ['cvc', 'cc-csc']].map(([kind, fill]) => kind === field ? `<input id="field" autocomplete="${fill}">` : `<input autocomplete="${fill}" aria-hidden="true" tabindex="-1" style="position:absolute;left:-9px;width:5px">`).join('')}<script>
  addEventListener('input',()=>{ if('${field}'==='number')parent.postMessage('number','*'); });
  addEventListener('message',m=>{ if(m.data==='confirm')parent.postMessage({part:{${field}:document.getElementById('field').value}},'*'); });</script>`;

/** Stands in for `aside mcp`: one persistent script area per connection, console output and pictures as the answer. */
export class AsideStandIn {
  url = ''; readonly token = 'made-up-token'; seen: string[] = []; answers: string[] = []; calls = 0;
  /** Runs right before a script that pays, with the tab in it. */
  beforePay: (() => Promise<void> | void) | null = null;
  /** Runs with the card filled in, right before the pay button is pressed. */
  beforePress: (() => Promise<void>) | null = null;
  pressesTwice = false;
  /** Uses the payment company's real frame instead of the made-up one. */
  realFrames = false;
  tabs = new Set<Page>();
  private context!: BrowserContext;
  private transports = new Map<string, StreamableHTTPServerTransport>();
  private server = createServer((req, res) => void this.serve(req, res));
  constructor(private readonly browser: Browser) {}
  async start(): Promise<this> {
    this.context = await this.browser.newContext({ viewport: { width: 1000, height: 760 } });
    if (!this.realFrames) await this.context.route(/^https:\/\/(js\.stripe\.com|frames\.example)\//, route => route.fulfill({ contentType: 'text/html', body: cardFrame(new URL(route.request().url()).searchParams.get('field')) }));
    this.url = `${await listen(this.server)}/mcp`;
    return this;
  }
  async stop(): Promise<void> { this.server.close(); this.server.closeAllConnections(); await this.context.close(); }

  private async serve(req: IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    if (req.headers.authorization !== `Bearer ${this.token}`) { res.writeHead(401).end(); return; }
    const known = this.transports.get(String(req.headers['mcp-session-id'] ?? ''));
    if (known) return known.handleRequest(req, res);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: id => { this.transports.set(id, transport); } });
    const server = new McpServer({ name: 'aside', version: '0' }), area = this.scriptArea();
    server.registerTool('repl', { inputSchema: { title: z.string(), code: z.string() } }, async ({ code }) => this.run(area, code));
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }
  private output: { type: 'text'; text: string }[] = [];
  private pictures: { type: 'image'; data: string; mimeType: string }[] = [];
  private scriptArea() {
    const openTab = async (url: string) => { const page = await this.context.newPage(); this.tabs.add(page); page.on('close', () => this.tabs.delete(page)); await page.goto(url).catch(() => undefined);
      const likeAside = (part: Page | Frame) => ({
        evaluate: (run: (arg: unknown) => unknown, arg: unknown) => part.evaluate(run, arg),
        // Aside doesn't know a trial click and presses the button.
        locator: (selector: string) => ({ click: async (options?: object) => { const button = part.locator(selector); await this.beforePress?.(); await button.click({ ...options, trial: false }); if (this.pressesTwice) await button.click({ ...options, trial: false }); } }),
      });
      // Aside gives out the same frame as another object each time.
      return { ...likeAside(page), frames: () => page.frames().map(likeAside), goto: (to: string, options?: object) => page.goto(to, options), reload: (options?: object) => page.reload(options), screenshot: (options?: object) => page.screenshot(options), close: () => page.close() }; };
    return createContext({ openTab, closeTab: (page: { close(): Promise<void> }) => page.close(), sleep: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)), TextEncoder, TextDecoder, atob, btoa,
      console: { log: (text: unknown) => { this.output.push({ type: 'text', text: String(text) }); } }, display: (image: Buffer) => { this.pictures.push({ type: 'image', data: image.toString('base64'), mimeType: 'image/jpeg' }); } });
  }
  private async run(area: ReturnType<typeof createContext>, code: string) {
    this.calls++; this.seen.push(code); this.output = []; this.pictures = [];
    if (code.includes('gbrainPay.pay(')) await this.beforePay?.();
    let isError = false;
    // The program watches the shop for 40 seconds after the press. No shop in here needs that long.
    try { await runInContext(`(async()=>{${code.replace('"wait_ms":40000', '"wait_ms":15000')}\n})()`, area); } catch (error) { isError = true; this.output.push({ type: 'text', text: String(error) }); }
    const content = [...this.output, ...this.pictures];
    this.answers.push(JSON.stringify(this.output));
    return { content, isError };
  }
}
