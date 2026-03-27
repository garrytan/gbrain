// Shared helpers extracted from InboxQueue.tsx and DigestReviewer.tsx

export function apiFetch(url: string, csrfToken: string, options: RequestInit = {}) {
  return fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'X-CSRF-Token': csrfToken,
      ...options.headers,
    },
  });
}

export function scoreColor(score: number | null | undefined): string {
  if (score == null) return '#6b7280';
  if (score >= 50) return '#059669';
  if (score >= 20) return '#2563eb';
  if (score >= 0) return '#d97706';
  return '#dc2626';
}

export function timeAgo(dateStr: string | null): string {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  const now = new Date();
  const diff = now.getTime() - d.getTime();
  const hours = Math.floor(diff / (1000 * 60 * 60));
  if (hours < 1) return 'just now';
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '1d ago';
  if (days < 7) return `${days}d ago`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function scoreBadge(score: number | null | undefined): string {
  if (score == null) return 'Unscored';
  if (score >= 50) return 'Strong';
  if (score >= 20) return 'Good';
  if (score >= 0) return 'Neutral';
  return 'Low';
}

// ─── Status helpers (shared across DigestReviewer, InboxQueue, MembershipReviewer) ───

export function statusIcon(status: string): string {
  switch (status) {
    case 'approved': return '\u25CF'; // filled circle
    case 'pending': return '\u25CB'; // open circle
    case 'enriching': return '\u25D0'; // half circle (processing)
    case 'enriched': return '\u25CB'; // open circle (ready for review)
    case 'generating': return '\u25D0'; // half circle
    case 'generated': return '\u25CB';
    case 'sending': return '\u25D0';
    case 'skipped': return '\u2298'; // circle with line
    case 'archived': return '\u25D0'; // half circle (dormant)
    case 'blocked': return '\u2718'; // heavy X
    case 'sent': return '\u2713'; // checkmark
    case 'failed': return '\u2717'; // x mark
    case 'awaiting_reply': return '\u23F3'; // hourglass (waiting on them)
    default: return '\u25CB';
  }
}

export function statusColor(status: string): string {
  switch (status) {
    case 'approved': return '#2563eb';
    case 'pending': return '#6b7280';
    case 'enriching': return '#d97706';
    case 'enriched': return '#6b7280';
    case 'generating': return '#d97706';
    case 'generated': return '#6b7280';
    case 'sending': return '#d97706';
    case 'skipped': return '#9ca3af';
    case 'archived': return '#6B6355'; // earth-light (dormant)
    case 'blocked': return '#8A3A28'; // bridge-dark (danger)
    case 'sent': return '#059669';
    case 'failed': return '#dc2626';
    case 'awaiting_reply': return '#6B6355'; // earth-light (waiting on them)
    default: return '#6b7280';
  }
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export interface EmbeddableMedia {
  id: number;
  alt: string | null;
  url: string;
}

export function digestBodyToPreviewHtml(body: string, media: EmbeddableMedia[]): string {
  if (!body) return '';
  let html = body;

  // 0. Strip em dashes
  html = html.replace(/\s*—\s*/g, ', ');

  // 0b. Normalize bare garryslist.org URLs (without https://)
  html = html.replace(/(?<!\/)(?<!\w)garryslist\.org(\/\S*)?/g, (match) => `https://${match}`);

  // 1. Sanitize — strip HTML tags (except we'll add our own)
  html = escapeHtml(html);

  // 2. Resolve {{media:ID}} → <img> tags
  html = html.replace(/\{\{media:(\d+)(?:\|[^}]*)?\}\}/g, (_match, idStr) => {
    const id = parseInt(idStr, 10);
    const m = media.find(x => x.id === id);
    if (m) {
      return `<img src="${escapeHtml(m.url)}" width="350" style="max-width: 100%; height: auto; display: block; margin: 4px 0 2px 0;">`;
    }
    return '';
  });

  // 3. Strip [text](url) → plain text
  html = html.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

  // 4. Replace garryslist.org/apply and /account with pretty display text links
  html = html.replace(/https?:\/\/garryslist\.org\/apply\b/g,
    '<a href="https://garryslist.org/apply" style="color: #1a73e8;">garryslist.org/apply</a>');
  html = html.replace(/https?:\/\/garryslist\.org\/account\b/g,
    '<a href="https://garryslist.org/account" style="color: #1a73e8;">garryslist.org/account</a>');
  html = html.replace(/https?:\/\/garryslist\.org\/chat\b/g,
    '<a href="https://garryslist.org/chat" style="color: #1a73e8;">garryslist.org/chat</a>');

  // 5. Convert bare URLs → clickable <a> tags
  html = html.replace(/^(https?:\/\/\S+)$/gm, (url) => {
    return `<a href="${escapeHtml(url)}" style="color: #1a73e8;">${escapeHtml(url)}</a>`;
  });

  // 6. Convert inline URLs (not already inside an <a> tag) → clickable <a> tags
  html = html.replace(/(?<!href=")(?<!src=")(https?:\/\/[^\s<]+)/g, (url) => {
    if (html.includes(`>${url}</a>`)) return url;
    return `<a href="${escapeHtml(url)}" style="color: #1a73e8;">${escapeHtml(url)}</a>`;
  });

  // 7. Convert **text** → <b>text</b>
  html = html.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');

  // 7b. Convert __text__ → <u>text</u> (section headers)
  html = html.replace(/__([^_]+)__/g, '<u>$1</u>');

  // 8. Strip blank lines around <img> tags
  html = html.replace(/\n+(<img )/g, '\n$1');
  html = html.replace(/(margin: 4px 0 2px 0;">)\n+/g, '$1\n');

  // 9. Convert to Gmail compose format (<div> per line, not <br>)
  const lines = html.split('\n');
  const firstLine = lines.shift() || '';
  const divs = lines.map(line =>
    line.trim() === '' ? '<div><br></div>' : `<div>${line}</div>`
  );
  html = [firstLine, ...divs].join('\n');

  return html;
}
