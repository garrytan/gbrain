import { describe, test, expect } from 'bun:test';
import { createCipheriv, pbkdf2Sync, randomBytes } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  makeShareable,
  runPublish,
  extractTitle,
  encryptContent,
  decryptContent,
  generatePassword,
  generateHtml,
  PBKDF2_ITERATIONS,
  PBKDF2_LEGACY_ITERATIONS,
  ENCRYPTED_ENVELOPE_VERSION,
  type EncryptedContent,
} from '../src/commands/publish.ts';

describe('makeShareable', () => {
  test('strips YAML frontmatter', () => {
    const input = '---\ntitle: Secret\ntype: person\n---\n\n# Jane Doe\n\nPublic content.';
    const result = makeShareable(input);
    expect(result).not.toContain('title: Secret');
    expect(result).not.toContain('type: person');
    expect(result).toContain('# Jane Doe');
    expect(result).toContain('Public content.');
  });

  test('strips [Source: ...] citations', () => {
    const input = 'Jane is CTO [Source: Crustdata enrichment, 2026-04-01] of Acme.';
    expect(makeShareable(input)).toBe('Jane is CTO of Acme.');
  });

  test('strips multi-format citations', () => {
    const input = 'Fact one [Source: User, meeting, 2026-04-01]. Fact two [Source: compiled from timeline].';
    const result = makeShareable(input);
    expect(result).not.toContain('[Source:');
    expect(result).toContain('Fact one');
    expect(result).toContain('Fact two');
  });

  test('redacts confirmation numbers', () => {
    const input = '**Confirmation:** ABC123DEF456';
    expect(makeShareable(input)).toBe('**Confirmation:**');
    expect(makeShareable(input)).not.toContain('ABC123DEF456');
  });

  test('never says a code is hidden, and leaves ordinary words alone (#13389)', () => {
    for (const text of [
      'Confirmation number: ABC123', 'Confirmation code: XKQPLM', '**Confirmation number:** ABC123DEF', 'CONFIRMATION NUMBER: ABC123',
      'We met Alice Example at the conference in Lisbon.', 'Confidence: high. Keep the draft confidential.', 'CONFIDENTIAL', 'Confirmation: pending',
      'Confirmation:\n\nTravel details',
    ]) expect(makeShareable(text)).toBe(text);
    for (const [text, shared] of [
      ['Confirmation: ABC123, seat 4', 'Confirmation:, seat 4'], ['Confirmation ABC123DEF', 'Confirmation'], ['# Confirmation\n\nConfirmation: ABC123', '# Confirmation\n\nConfirmation:'], ['Confirmation#482913', 'Confirmation#'],
      ['conf #ABC123', 'conf #'], ['conf QXKRTN', 'conf'], ['confQXKRTN', 'conf'], ['CONF ABCDEF', 'CONF'], ['Confirmation: QXKRTN', 'Confirmation:'],
      ['Confirmation: 482913 77', 'Confirmation: 77'], ['CONFIRMATION DETAILS: ABC123', 'CONFIRMATION: ABC123'],
    ]) expect(makeShareable(text!)).toBe(shared!);
  });

  test('the command tells the reader to check the page, for every kind of output (#13389)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'publish-13389-'));
    const lines: string[] = [];
    const log = console.log;
    try {
      writeFileSync(join(dir, 'trip.md'), '# Trip\n\nConfirmation number: ABC123\n');
      console.log = (line: string) => { lines.push(line); };
      for (const [out, ...flags] of [['a.html'], ['b.html', '--password', 'pw'], ['c.md', '--markdown']]) {
        await runPublish([join(dir, 'trip.md'), '--out', join(dir, out!), ...flags]);
      }
    } finally { console.log = log; rmSync(dir, { recursive: true, force: true }); }
    expect(lines.filter(line => line.trim() === 'GBrain masks some codes, but not all. Read the page before you share it.')).toHaveLength(3);
  });

  test('strips brain cross-links, keeps display text', () => {
    const input = 'Works with [Jane Doe](../people/jane-doe.md) at Acme.';
    const result = makeShareable(input);
    expect(result).toBe('Works with Jane Doe at Acme.');
    expect(result).not.toContain('../people/');
  });

  test('preserves external URLs', () => {
    const input = 'See [their blog](https://example.com/blog) for details.';
    expect(makeShareable(input)).toContain('https://example.com/blog');
  });

  test('removes See also lines', () => {
    const input = '# Title\n\nContent.\n\n- See also: ../companies/acme.md\n\nMore content.';
    const result = makeShareable(input);
    expect(result).not.toContain('See also');
    expect(result).toContain('More content');
  });

  test('removes Timeline section', () => {
    const input = '# Title\n\nPublic content.\n\n---\n\n## Timeline\n\n- 2026-04-01 | Secret event';
    const result = makeShareable(input);
    expect(result).toContain('Public content.');
    expect(result).not.toContain('Timeline');
    expect(result).not.toContain('Secret event');
  });

  test('collapses excessive blank lines', () => {
    const input = '# Title\n\n\n\n\nContent.';
    expect(makeShareable(input)).toBe('# Title\n\nContent.');
  });

  test('handles empty input', () => {
    expect(makeShareable('')).toBe('');
  });

  test('handles frontmatter-only input', () => {
    const input = '---\ntitle: Test\n---\n';
    expect(makeShareable(input)).toBe('');
  });

  test('strips .raw/ relative links', () => {
    const input = 'See [raw data](.raw/crustdata.json) for source.';
    const result = makeShareable(input);
    expect(result).toBe('See raw data for source.');
  });
});

describe('extractTitle', () => {
  test('extracts H1 title', () => {
    expect(extractTitle('# Jane Doe\n\nContent.')).toBe('Jane Doe');
  });

  test('extracts title with formatting', () => {
    expect(extractTitle('# **Bold** Title\n\nContent.')).toBe('**Bold** Title');
  });

  test('returns "Document" when no H1', () => {
    expect(extractTitle('No heading here.')).toBe('Document');
  });

  test('ignores H2 and lower', () => {
    expect(extractTitle('## Not H1\n\nContent.')).toBe('Document');
  });

  test('picks first H1 when multiple exist', () => {
    expect(extractTitle('# First\n\n# Second')).toBe('First');
  });
});

describe('encryptContent', () => {
  test('returns salt, iv, and ciphertext', () => {
    const result = encryptContent('hello world', 'password123');
    expect(result.salt).toBeTruthy();
    expect(result.iv).toBeTruthy();
    expect(result.ciphertext).toBeTruthy();
  });

  test('produces valid base64', () => {
    const result = encryptContent('test content', 'pw');
    expect(() => Buffer.from(result.salt, 'base64')).not.toThrow();
    expect(() => Buffer.from(result.iv, 'base64')).not.toThrow();
    expect(() => Buffer.from(result.ciphertext, 'base64')).not.toThrow();
  });

  test('different passwords produce different ciphertext', () => {
    const a = encryptContent('same text', 'password1');
    const b = encryptContent('same text', 'password2');
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  test('same password produces different output (random salt/iv)', () => {
    const a = encryptContent('same text', 'same password');
    const b = encryptContent('same text', 'same password');
    expect(a.salt).not.toBe(b.salt);
    expect(a.iv).not.toBe(b.iv);
  });

  test('handles unicode content', () => {
    const result = encryptContent('Hello -- arrows -> and quotes "test"', 'pw');
    expect(result.ciphertext).toBeTruthy();
  });

  test('handles empty string', () => {
    const result = encryptContent('', 'pw');
    expect(result.ciphertext).toBeTruthy();
  });
});

describe('generatePassword', () => {
  test('default length is 16', () => {
    expect(generatePassword()).toHaveLength(16);
  });

  test('custom length', () => {
    expect(generatePassword(8)).toHaveLength(8);
    expect(generatePassword(32)).toHaveLength(32);
  });

  test('excludes ambiguous characters', () => {
    // No 0, O, l, 1, I (all excluded from the charset)
    for (let i = 0; i < 50; i++) {
      const pw = generatePassword(32);
      expect(pw).not.toMatch(/[0OlI1]/);
    }
  });

  test('generates unique passwords', () => {
    const passwords = new Set(Array.from({ length: 20 }, () => generatePassword()));
    expect(passwords.size).toBe(20);
  });
});

describe('generateHtml', () => {
  test('generates valid HTML with title', () => {
    const html = generateHtml({ title: 'Test Page', markdown: '# Hello\n\nWorld.' });
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<title>Test Page</title>');
    expect(html).toContain('marked.parse');
  });

  test('includes markdown content as JSON', () => {
    const html = generateHtml({ title: 'T', markdown: '# Test Content' });
    expect(html).toContain('# Test Content');
  });

  test('escapes HTML in title', () => {
    const html = generateHtml({ title: '<script>alert("xss")</script>', markdown: 'x' });
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  test('includes password UI when encrypted', () => {
    const encrypted = encryptContent('secret', 'pw');
    const html = generateHtml({ title: 'T', markdown: 'x', encrypted });
    expect(html).toContain('pw-overlay');
    expect(html).toContain('pw-form');
    expect(html).toContain('Enter password');
    expect(html).toContain('window.__SALT');
    expect(html).toContain('window.__IV');
    expect(html).toContain('window.__CT');
  });

  test('no password UI when unencrypted', () => {
    const html = generateHtml({ title: 'T', markdown: 'x' });
    expect(html).not.toContain('pw-overlay');
    expect(html).not.toContain('window.__SALT');
  });

  test('includes dark mode CSS', () => {
    const html = generateHtml({ title: 'T', markdown: 'x' });
    expect(html).toContain('prefers-color-scheme: dark');
  });

  test('markdown that contains a closing script tag cannot end the page script', () => {
    const html = generateHtml({ title: 'T', markdown: '```html\n</script><img src=x onerror=alert(1)>\n```' });
    const body = html.slice(html.lastIndexOf('<script>'));
    expect(body.match(/<\/script>/gi)?.length).toBe(1);
    expect(body).toContain('\\u003c/script>\\u003cimg src=x onerror=alert(1)>');
  });

  test('both page kinds render through the sanitizer with no inline handlers or outside resources', () => {
    for (const encrypted of [null, encryptContent('# x', 'pw')]) {
      const html = generateHtml({ title: 'T', markdown: '# x', encrypted });
      expect(html).toContain('content.innerHTML = sanitizeHtml(marked.parse(markdown))');
      expect(html).not.toMatch(/innerHTML = marked\.parse/);
      expect(html).toContain("addEventListener('click'");
      expect(html).not.toMatch(/<[a-z]+[^>]*\son[a-z]+=/i);
      expect(html).not.toMatch(/\s(src|href)=["']?https?:/i);
    }
  });

  test('inlines marked.js (no CDN dependency)', () => {
    const html = generateHtml({ title: 'T', markdown: 'x' });
    expect(html).not.toContain('cdn.jsdelivr.net');
    expect(html).toContain('marked');
  });
});

describe('PBKDF2 v2 hardening, backward-compatible v1 decrypt, and unbiased password RNG', () => {
  function encryptLegacyV1(plaintext: string, password: string): EncryptedContent {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = pbkdf2Sync(password, salt, 100_000, 32, 'sha256');
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      ciphertext: Buffer.concat([ct, tag]).toString('base64'),
    };
  }

  async function runBrowserDecrypt(
    html: string,
    password: string,
    overrideGlobals?: { __ENC_V?: unknown; __PBKDF2_ITER?: unknown; omitMeta?: boolean },
  ): Promise<{ unlocked: boolean; rendered: string | null; errorText: string }> {
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const varsScript = scripts[0]!;
    const decryptScript = scripts[scripts.length - 1]!;

    const win: Record<string, unknown> = { isSecureContext: true };
    const elements: Record<string, {
      value: string;
      checked: boolean;
      innerHTML: string;
      textContent: string;
      style: Record<string, string>;
      removed: boolean;
      listeners: Record<string, Array<(e?: unknown) => unknown>>;
      addEventListener(ev: string, fn: (e?: unknown) => unknown): void;
      remove(): void;
      focus(): void;
      classList: { remove(): void; add(): void };
      offsetWidth: number;
    }> = {};
    const makeEl = (id: string) => {
      const el = {
        value: password,
        checked: false,
        innerHTML: '',
        textContent: '',
        style: {} as Record<string, string>,
        removed: false,
        listeners: {} as Record<string, Array<(e?: unknown) => unknown>>,
        addEventListener(ev: string, fn: (e?: unknown) => unknown) {
          (this.listeners[ev] ??= []).push(fn);
        },
        remove() {
          this.removed = true;
        },
        focus() {},
        classList: { remove() {}, add() {} },
        offsetWidth: 0,
      };
      elements[id] = el;
      return el;
    };
    const pwOverlay = makeEl('pw-overlay');
    const pwForm = makeEl('pw-form');
    makeEl('pw-input');
    const pwError = makeEl('pw-error');
    makeEl('pw-remember');
    makeEl('content');
    const pwCard = makeEl('pw-card');

    let rendered: string | null = null;
    const documentStub = {
      getElementById(id: string) {
        return elements[id] ?? null;
      },
      querySelector(sel: string) {
        return sel === '.pw-card' ? pwCard : null;
      },
      createElement() {
        return { innerHTML: '', querySelectorAll: () => [] };
      },
    };
    const markedStub = {
      parse(md: string) {
        rendered = md;
        return md;
      },
    };
    const localStorageStub = { getItem: () => null, setItem: () => {} };
    const locationStub = { pathname: '/test.html' };

    new Function('window', varsScript)(win);
    if (overrideGlobals?.omitMeta) {
      delete win.__ENC_V;
      delete win.__PBKDF2_ITER;
    } else {
      if (overrideGlobals && '__ENC_V' in overrideGlobals) win.__ENC_V = overrideGlobals.__ENC_V;
      if (overrideGlobals && '__PBKDF2_ITER' in overrideGlobals) win.__PBKDF2_ITER = overrideGlobals.__PBKDF2_ITER;
    }

    const wrapped = decryptScript.replace(
      'function renderPage(markdown) {',
      'function renderPage(markdown) { window.__RENDERED = markdown; return;',
    );
    new Function('window', 'document', 'marked', 'localStorage', 'location', wrapped)(
      win,
      documentStub,
      markedStub,
      localStorageStub,
      locationStub,
    );

    const submitHandler = pwForm.listeners['submit']?.[0];
    expect(submitHandler).toBeDefined();
    await submitHandler!({ preventDefault() {} });

    return {
      unlocked: pwOverlay.removed,
      rendered: typeof win.__RENDERED === 'string' ? (win.__RENDERED as string) : rendered,
      errorText: pwError.textContent,
    };
  }

  test('encryptContent emits version 2 envelope with 600,000 PBKDF2-SHA256 iterations', () => {
    expect(ENCRYPTED_ENVELOPE_VERSION).toBe(2);
    expect(PBKDF2_ITERATIONS).toBe(600_000);
    expect(PBKDF2_LEGACY_ITERATIONS).toBe(100_000);

    const env = encryptContent('# Secret Plan\n\nBody text.', 'correct-horse');
    expect(env.version).toBe(2);
    expect(env.iterations).toBe(600_000);
    expect(decryptContent(env, 'correct-horse')).toBe('# Secret Plan\n\nBody text.');
    expect(decryptContent(env, 'wrong-password')).toBeNull();
  });

  test('decryptContent supports empty plaintext, unicode, and large 8 MiB documents on v2 envelopes', () => {
    const emptyEnv = encryptContent('', 'pw');
    expect(decryptContent(emptyEnv, 'pw')).toBe('');
    const uniEnv = encryptContent('Unicode: café — 日本語', 'p@ss');
    expect(decryptContent(uniEnv, 'p@ss')).toBe('Unicode: café — 日本語');

    const large = 'A'.repeat(8 * 1024 * 1024);
    const largeEnv = encryptContent(large, 'big-doc-pw');
    expect(decryptContent(largeEnv, 'big-doc-pw')).toBe(large);
    expect(decryptContent(largeEnv, 'wrong')).toBeNull();
  }, 15_000);

  test('decryptContent preserves backward compatibility with legacy v1 100,000-iteration payloads', () => {
    const legacy = encryptLegacyV1('# Legacy Page\n\nStill readable.', 'old-pw');
    expect(legacy.version).toBeUndefined();
    expect(legacy.iterations).toBeUndefined();
    expect(decryptContent(legacy, 'old-pw')).toBe('# Legacy Page\n\nStill readable.');
    expect(decryptContent({ ...legacy, version: 1 }, 'old-pw')).toBe('# Legacy Page\n\nStill readable.');
    expect(decryptContent({ ...legacy, version: 1, iterations: 100_000 }, 'old-pw')).toBe('# Legacy Page\n\nStill readable.');
    expect(decryptContent(legacy, 'wrong-pw')).toBeNull();
  });

  test('decryptContent fails closed on invalid, downgraded, or malformed envelopes', () => {
    const v2 = encryptContent('secret', 'pw');
    const v1 = encryptLegacyV1('legacy', 'pw');
    const badEnvelopes: Array<Record<string, unknown>> = [
      { ...v2, iterations: 100_000 },
      { ...v2, iterations: undefined },
      { ...v2, iterations: 600_000.5 },
      { ...v2, iterations: '600000' },
      { ...v2, iterations: null },
      { ...v2, iterations: 5_000_000 },
      { ...v1, version: 1, iterations: 50_000 },
      { ...v1, version: 1, iterations: 600_000 },
      { ...v2, version: 3 },
      { ...v2, version: 0 },
      { ...v2, version: null },
      { ...v2, salt: 'not-valid-b64!!!' },
      { ...v2, salt: 'AAAAAAAAAAAAAAAAAAAAAAAB' },
      { ...v2, salt: 'AAAAAAAAAAAAAAAAAAAAAB==' },
      { ...v2, salt: '====' },
      { ...v2, salt: Buffer.alloc(8).toString('base64') },
      { ...v2, iv: Buffer.alloc(8).toString('base64') },
      { ...v2, ciphertext: Buffer.alloc(15).toString('base64') },
    ];
    for (const bad of badEnvelopes) {
      expect(decryptContent(bad as unknown as EncryptedContent, 'pw')).toBeNull();
    }

    const ctBuf = Buffer.from(v2.ciphertext, 'base64');
    ctBuf[ctBuf.length - 1] ^= 0xff;
    expect(decryptContent({ ...v2, ciphertext: ctBuf.toString('base64') }, 'pw')).toBeNull();
  });

  test('generateHtml emits v2 metadata, rejects invalid envelopes, escapes <, and attaches submit before auto-unlock', () => {
    const v2 = encryptContent('# V2 Doc', 'pw');
    const html = generateHtml({ title: 'T', markdown: '# V2 Doc', encrypted: v2 });
    expect(html).toContain('window.__ENC_V = 2;');
    expect(html).toContain('window.__PBKDF2_ITER = 600000;');

    const v1 = encryptLegacyV1('# V1 Doc', 'pw');
    const v1Html = generateHtml({ title: 'T', markdown: '# V1 Doc', encrypted: v1 });
    expect(v1Html).toContain('window.__ENC_V = 1;');
    expect(v1Html).toContain('window.__PBKDF2_ITER = 100000;');

    expect(() => generateHtml({ title: 'T', markdown: 'x', encrypted: { ...v2, version: 2, iterations: 100_000 } })).toThrow();
    expect(() => generateHtml({ title: 'T', markdown: 'x', encrypted: { ...v2, version: 99 } })).toThrow();

    const listenerPos = html.indexOf("getElementById('pw-form').addEventListener('submit'");
    const autoUnlockPos = html.indexOf('const saved = localStorage.getItem(STORAGE_KEY)');
    expect(listenerPos).toBeGreaterThan(-1);
    expect(autoUnlockPos).toBeGreaterThan(listenerPos);
  });

  test('browser decrypt script unlocks v2 (600k), empty plaintext, and legacy v1 (100k + omitted metadata) via real WebCrypto', async () => {
    const v2 = encryptContent('# Hello V2', 'pw-v2');
    const v2Html = generateHtml({ title: 'T', markdown: '# Hello V2', encrypted: v2 });
    const r2 = await runBrowserDecrypt(v2Html, 'pw-v2');
    expect(r2).toEqual({ unlocked: true, rendered: '# Hello V2', errorText: '' });

    const rWrong = await runBrowserDecrypt(v2Html, 'wrong');
    expect(rWrong.unlocked).toBe(false);
    expect(rWrong.errorText).toBe('Wrong password. Try again.');

    const emptyV2 = encryptContent('', 'pw-empty');
    const emptyHtml = generateHtml({ title: 'T', markdown: '', encrypted: emptyV2 });
    const rEmpty = await runBrowserDecrypt(emptyHtml, 'pw-empty');
    expect(rEmpty).toEqual({ unlocked: true, rendered: '', errorText: '' });

    const v1 = encryptLegacyV1('# Hello Legacy V1', 'pw-v1');
    const v1Html = generateHtml({ title: 'T', markdown: '# Hello Legacy V1', encrypted: v1 });
    const r1 = await runBrowserDecrypt(v1Html, 'pw-v1');
    expect(r1).toEqual({ unlocked: true, rendered: '# Hello Legacy V1', errorText: '' });

    const r1Omitted = await runBrowserDecrypt(v1Html, 'pw-v1', { omitMeta: true });
    expect(r1Omitted).toEqual({ unlocked: true, rendered: '# Hello Legacy V1', errorText: '' });

    const rDowngrade = await runBrowserDecrypt(v2Html, 'pw-v2', { __ENC_V: 2, __PBKDF2_ITER: 100000 });
    expect(rDowngrade.unlocked).toBe(false);
    expect(rDowngrade.errorText).toContain('Unsupported or corrupted');

    const rUnknown = await runBrowserDecrypt(v2Html, 'pw-v2', { __ENC_V: 99, __PBKDF2_ITER: 600000 });
    expect(rUnknown.unlocked).toBe(false);
    expect(rUnknown.errorText).toContain('Unsupported or corrupted');
  }, 30_000);

  test('browser unlock is idempotent when saved-password auto-unlock and manual submit race', async () => {
    const v2 = encryptContent('# Race Safe', 'pw-race');
    const html = generateHtml({ title: 'T', markdown: '# Race Safe', encrypted: v2 });
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const varsScript = scripts.find((s) => s.includes('window.__SALT'))!;
    const decryptScript = scripts.find((s) => s.includes('function resolveIterations'))!;

    const win: Record<string, unknown> = {};
    const elements: Record<string, { value: string; checked: boolean; style: { display: string }; textContent: string; disabled: boolean; listeners: Record<string, Array<(e?: unknown) => Promise<void> | void>>; addEventListener: (ev: string, fn: (e?: unknown) => Promise<void> | void) => void; remove: () => void; focus: () => void; classList: { remove: () => void; add: () => void }; offsetWidth: number }> = {};
    const makeEl = (id: string) => {
      const el = {
        value: id === 'pw-input' ? 'pw-race' : '',
        checked: false,
        style: { display: '' },
        textContent: '',
        disabled: false,
        listeners: {} as Record<string, Array<(e?: unknown) => Promise<void> | void>>,
        addEventListener(ev: string, fn: (e?: unknown) => Promise<void> | void) {
          (this.listeners[ev] ??= []).push(fn);
        },
        remove() {
          delete elements[id];
        },
        focus() {},
        classList: { remove() {}, add() {} },
        offsetWidth: 0,
      };
      elements[id] = el;
      return el;
    };
    makeEl('pw-overlay');
    const pwForm = makeEl('pw-form');
    makeEl('pw-input');
    makeEl('pw-error');
    makeEl('pw-remember');
    makeEl('content');
    const pwCard = makeEl('pw-card');
    const pwBtn = makeEl('pw-btn');

    const documentStub = {
      getElementById(id: string) {
        return elements[id] ?? null;
      },
      querySelector(sel: string) {
        if (sel === '.pw-card') return pwCard;
        if (sel === '#pw-form button[type="submit"]') return pwBtn;
        return null;
      },
      createElement() {
        return { innerHTML: '', querySelectorAll: () => [] };
      },
    };
    const markedStub = { parse: (md: string) => md };
    const localStorageStub = { getItem: () => 'pw-race', setItem: () => {} };
    const locationStub = { pathname: '/race.html' };

    new Function('window', varsScript)(win);
    const wrapped = decryptScript
      .replace(
        'function renderPage(markdown) {',
        'function renderPage(markdown) { window.__RENDER_COUNT = (window.__RENDER_COUNT || 0) + 1; window.__RENDERED = markdown; return;',
      )
      .replace('(async () => {', 'window.__INIT_PROMISE = (async () => {');
    new Function('window', 'document', 'marked', 'localStorage', 'location', wrapped)(
      win,
      documentStub,
      markedStub,
      localStorageStub,
      locationStub,
    );

    const submitHandler = pwForm.listeners['submit']?.[0];
    expect(submitHandler).toBeDefined();
    await Promise.all([
      win.__INIT_PROMISE as Promise<void>,
      submitHandler!({ preventDefault() {} }),
      submitHandler!({ preventDefault() {} }),
    ]);

    expect(Number(win.__RENDER_COUNT ?? 0)).toBe(1);
    expect(win.__RENDERED).toBe('# Race Safe');
    expect(elements['pw-overlay']).toBeUndefined();
  }, 30_000);

  test('generatePassword uses unbiased crypto.randomInt (no 256 % 56 modulo bias) and validates length', () => {
    expect(() => generatePassword(-1)).toThrow(RangeError);
    expect(() => generatePassword(1.5)).toThrow(RangeError);
    expect(generatePassword(0)).toBe('');

    const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const counts = new Map<string, number>();
    for (const c of alphabet) counts.set(c, 0);
    const total = alphabet.length * 2000;
    const sample = generatePassword(total);
    for (const ch of sample) {
      expect(counts.has(ch)).toBe(true);
      counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    const expected = total / alphabet.length;
    let chiSq = 0;
    for (const count of counts.values()) {
      chiSq += ((count - expected) ** 2) / expected;
    }
    expect(chiSq).toBeLessThan(150);
  });
});

describe('runPublish title privacy', () => {
  test('uses neutral Document title with --password when --title is omitted, keeps explicit --title and cleartext titles', async () => {
    const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { runPublish } = await import('../src/commands/publish.ts');

    const dir = mkdtempSync(join(tmpdir(), 'gbrain-publish-title-'));
    try {
      const pagePath = join(dir, 'deal.md');
      const secretHeading = 'Acme -- Deal Analysis';
      writeFileSync(pagePath, `# ${secretHeading}\n\nConfidential memo body.\n`, 'utf-8');

      const encryptedDefaultOut = join(dir, 'encrypted-default.html');
      await runPublish([pagePath, '--password', 'pw-1234', '--out', encryptedDefaultOut]);
      const encryptedDefaultHtml = readFileSync(encryptedDefaultOut, 'utf-8');
      expect(encryptedDefaultHtml).toContain('<title>Document</title>');
      expect(encryptedDefaultHtml).not.toContain(secretHeading);

      const encryptedExplicitOut = join(dir, 'encrypted-explicit.html');
      await runPublish([pagePath, '--password', 'pw-1234', '--title', 'Shared page', '--out', encryptedExplicitOut]);
      const encryptedExplicitHtml = readFileSync(encryptedExplicitOut, 'utf-8');
      expect(encryptedExplicitHtml).toContain('<title>Shared page</title>');
      expect(encryptedExplicitHtml).not.toContain(secretHeading);

      const plainOut = join(dir, 'plain.html');
      await runPublish([pagePath, '--out', plainOut]);
      const plainHtml = readFileSync(plainOut, 'utf-8');
      expect(plainHtml).toContain(`<title>${secretHeading}</title>`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

