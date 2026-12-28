export interface PreviewSpan {
  pattern: string;
  value: string;
  start: number;
}

export function shareLinkKeyIsReal(value: string): boolean {
  const key = value.replace(/(?:=|%3d){1,2}$/i, '');
  if (key.length < 20) return false;
  if (Number(/[A-Z]/.test(key)) + Number(/[a-z]/.test(key)) + Number(/[0-9]/.test(key)) < 2) return false;

  const counts = new Map<string, number>();
  for (const c of key) counts.set(c, (counts.get(c) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / key.length;
    entropy -= p * Math.log2(p);
  }
  return entropy >= 3;
}

export function shareLinkValueForms(value: string): string[] {
  const out: string[] = [];
  const decoded = value.replace(/%3d/gi, '=');
  if (decoded !== value) out.push(decoded);
  const unpadded = decoded.replace(/={1,2}$/, '');
  if (unpadded !== decoded && unpadded !== value) out.push(unpadded);
  return out;
}

const PREVIEW_ECHO_SKIP = new Set(['private_key_pem', 'db_url_credentials', 'url_credentials', 'basic_auth']);
const PREVIEW_ECHO_CAP = 64;
const PREVIEW_ECHO_MAX_LEN = 512;

export function previewLineSpans(lineText: string, claimed: readonly PreviewSpan[]): PreviewSpan[] {
  const sorted = [...claimed].sort((a, b) => a.start - b.start);
  const needles: Array<{ text: string; pattern: string }> = [];
  const seen = new Set<string>();
  let shareCount = 0;
  let otherCount = 0;
  for (const sp of sorted) {
    if (PREVIEW_ECHO_SKIP.has(sp.pattern) || sp.value.length < 12 || sp.value.length > PREVIEW_ECHO_MAX_LEN) continue;
    const isShare = sp.pattern === 'password_manager_share_link';
    if (isShare ? shareCount >= PREVIEW_ECHO_CAP : otherCount >= PREVIEW_ECHO_CAP) continue;
    const forms = isShare ? [sp.value, ...shareLinkValueForms(sp.value)] : [sp.value];
    for (const text of forms) {
      if (text.length < 12 || seen.has(text)) continue;
      if (isShare ? shareCount >= PREVIEW_ECHO_CAP : otherCount >= PREVIEW_ECHO_CAP) break;
      seen.add(text);
      needles.push({ text, pattern: sp.pattern });
      if (isShare) shareCount++;
      else otherCount++;
    }
  }
  if (!needles.length) return sorted;
  needles.sort((a, b) => b.text.length - a.text.length);
  const nextPos = needles.map((n) => lineText.indexOf(n.text, 0));
  const out: PreviewSpan[] = [];
  const scanGap = (gapStart: number, gapEnd: number) => {
    if (gapEnd - gapStart < 12) return;
    let cursor = gapStart;
    while (cursor <= gapEnd - 12) {
      let bestAt = -1;
      let best: { text: string; pattern: string } | null = null;
      for (let j = 0; j < needles.length; j++) {
        let pos = nextPos[j]!;
        if (pos === -1) continue;
        if (pos < cursor) {
          pos = lineText.indexOf(needles[j]!.text, cursor);
          nextPos[j] = pos;
          if (pos === -1) continue;
        }
        if (pos + needles[j]!.text.length > gapEnd) continue;
        if (bestAt === -1 || pos < bestAt) {
          bestAt = pos;
          best = needles[j]!;
        }
      }
      if (!best) break;
      out.push({ pattern: best.pattern, value: best.text, start: bestAt });
      cursor = bestAt + best.text.length;
    }
  };
  let at = 0;
  for (const sp of sorted) {
    scanGap(at, sp.start);
    out.push(sp);
    at = sp.start + sp.value.length;
  }
  scanGap(at, lineText.length);
  return out;
}

export function shareLinkPatterns(escapeBoundary: string) {
  const port = '(?::[0-9]{1,5})?';
  const id = '[A-Za-z0-9_-]{1,128}';
  const nonSlashEscape = String.raw`(?!%2f|\\u002f|\\x2f|\\U0000002f)` + escapeBoundary;
  const rawMode = {
    slash: '\\\\{0,3}/',
    hash: '#',
    scheme: 'https?:(?:\\\\{0,3}/){2}',
    query: String.raw`(?:\?[^\s#"'<>()[\]]{0,256})?`,
    fragment: '([A-Za-z0-9_-]{20,}={0,2})',
    sep: '#',
  };
  const encMode = {
    slash: '%2f',
    hash: '%23',
    scheme: 'https?%3a(?:%2f){2}',
    query: String.raw`(?:%3f(?:[^\s#"'<>()[\]%&]|%(?!23|20)){0,256})?`,
    fragment: '([A-Za-z0-9_-]{20,}(?:%3d){0,2})',
    sep: '%23',
  };

  const shareHostRe = /(?:share\.1password\.|(?:send|vault)\.bitwarden\.|pass\.proton\.me|keepersecurity\.|yopass\.se)/i;
  const providers: Array<{ host: string; route: (s: string, os: string, q: string, h: string, hr: string) => string }> = [
    { host: String.raw`share\.1password\.(?:com|ca|eu)`, route: (s, os, q, h) => `${s}s(?:${s}[A-Za-z0-9_-]{1,64})?${os}${q}${h}` },
    { host: String.raw`send\.bitwarden\.(?:com|eu)`, route: (s, _os, _q, _h, hr) => `${hr}(?:send${s})?${id}${s}` },
    { host: String.raw`vault\.bitwarden\.(?:com|eu)`, route: (s, _os, _q, _h, hr) => `${hr}send${s}${id}${s}` },
    { host: String.raw`pass\.proton\.me`, route: (s, os, q, h) => `${s}(?:s|secure-link)${s}${id}${os}${q}${h}` },
    { host: String.raw`(?:(?:www\.)?keepersecurity\.(?:com|eu|com\.au|jp|ca|us)|govcloud\.keepersecurity\.us)`, route: (s, os, q, h) => `${s}vault${s}share${os}${q}${h}` },
    { host: String.raw`(?:share\.)?yopass\.se`, route: (s, _os, _q, _h, hr) => `${hr}[sf]${s}${id}${s}` },
  ];

  return [rawMode, encMode].map((m) => {
    const os = `(?:${m.slash})?`;
    const hr = `${os}${m.query}${m.hash}${os}`;
    const hostRoutes = `(?:${providers.map(({ host, route }) => `${host}${port}${route(m.slash, os, m.query, m.hash, hr)}`).join('|')})`;
    return {
      name: 'password_manager_share_link',
      prebuilt: true,
      flags: 'gi',
      source: `((?:(?:^|[^A-Za-z0-9_.-])${m.scheme}|(?:^|[^A-Za-z0-9_./-]))${hostRoutes})${m.fragment}`,
      escaped: `((?:${escapeBoundary}${m.scheme}|${nonSlashEscape})${hostRoutes})${m.fragment}`,
      precheck: (line: string) => line.includes(m.sep) && shareHostRe.test(line),
      validate: shareLinkKeyIsReal,
    };
  });
}
