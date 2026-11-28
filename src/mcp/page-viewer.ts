/** Self-contained reading UI for MCP hosts that render MCP Apps. */
export const PAGE_VIEWER_URI = 'ui://gbrain/page-v1';

export const PAGE_VIEWER_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="color-scheme" content="dark light">
  <title>GBrain · Page</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #101319; --panel: #171c24; --ink: #e8e5dc; --muted: #9ba3ad;
      --line: #303844; --accent: #b9d7c1; --link: #a9c7ff;
      --serif: Georgia, 'Iowan Old Style', serif;
      --sans: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      min-height: 100vh; margin: 0; color: var(--ink);
      background: radial-gradient(ellipse at 50% -20%, #27302d 0, transparent 55%), var(--bg);
      font: 16px/1.7 var(--sans);
    }
    .shell { max-width: 900px; margin: auto; padding: clamp(18px, 5vw, 56px) clamp(18px, 5vw, 52px) 80px; }
    .top {
      display: grid; grid-template-columns: 1fr minmax(0, 2fr) 1fr; align-items: center; gap: 12px;
      margin-bottom: clamp(34px, 7vw, 74px); padding-bottom: 15px;
      border-bottom: 1px solid var(--line); color: var(--muted);
      font-size: 12px;
    }
    .brand { color: var(--accent); font-weight: 700; letter-spacing: .14em; text-transform: uppercase; }
    .crumb { overflow: hidden; text-align: center; text-overflow: ellipsis; white-space: nowrap; }
    #back { justify-self: end; white-space: nowrap; }
    .eyebrow { margin: 0 0 10px; color: var(--accent); font-size: 12px; letter-spacing: .12em; text-transform: uppercase; }
    .title { max-width: 780px; margin: 0 0 36px; font: 500 clamp(34px, 7vw, 58px)/1.08 var(--serif); letter-spacing: -.035em; }
    .rule { height: 1px; margin-bottom: 35px; background: var(--line); }
    .content { max-width: 700px; overflow-wrap: anywhere; font: 18px/1.82 var(--serif); }
    .content h1, .content h2, .content h3 { margin: 1.8em 0 .55em; font-family: var(--serif); font-weight: 500; line-height: 1.2; letter-spacing: -.02em; }
    .content h1 { font-size: 2em; } .content h2 { font-size: 1.55em; } .content h3 { font-size: 1.2em; }
    .content p { margin: 0 0 1.12em; }
    .content ul, .content ol { padding-left: 1.4em; }
    .content li { margin: .35em 0; padding-left: .2em; }
    .content blockquote { margin: 1.2em 0; padding: .15em 0 .15em 1.1em; border-left: 2px solid var(--accent); color: #c2c7c6; }
    .content a { color: var(--link); cursor: pointer; text-decoration-color: #7895ca; text-underline-offset: 3px; }
    .content a:hover { color: #d3e1ff; }
    .content code { padding: .15em .35em; border-radius: 4px; background: #242b34; font: .78em ui-monospace, SFMono-Regular, monospace; }
    .content hr { margin: 2em 0; border: 0; border-top: 1px solid var(--line); }
    .notice { padding: 22px; border: 1px solid var(--line); border-radius: 12px; background: var(--panel); color: var(--muted); font: 14px/1.6 var(--sans); }
    button { padding: 7px 11px; border: 1px solid var(--line); border-radius: 8px; background: none; color: var(--muted); cursor: pointer; font: inherit; }
    button:hover { border-color: #697467; color: var(--ink); }
    .loading { color: var(--muted); font: 15px var(--sans); }
    @media (max-width: 560px) {
      .shell { padding-top: 16px; } .top { margin-bottom: 40px; }
      .content { font-size: 17px; }
    }
    @media (prefers-color-scheme: light) {
      :root { color-scheme: light; --bg: #f7f6f1; --panel: #fff; --ink: #252a2c; --muted: #687078; --line: #d9ddd8; --accent: #496f57; --link: #315eaa; }
      .content blockquote { color: #4e5b55; }
      body { background: radial-gradient(ellipse at 50% -20%, #e0e9df 0, transparent 55%), var(--bg); }
    }
  </style>
</head>
<body>
  <main class="shell">
    <header class="top">
      <span class="brand">GBrain</span>
      <span class="crumb" id="crumb">Live page</span>
      <button id="back" type="button" aria-label="Go back" hidden>&#8592; Back</button>
    </header>
    <p class="eyebrow" id="kind">Knowledge page</p>
    <h1 class="title" id="title">Page</h1>
    <div class="rule"></div>
    <article class="content" id="content"><p class="loading">Opening page…</p></article>
  </main>
  <script>
    (function () {
      var params = new URLSearchParams(location.search);
      var current = params.get('slug') || '';
      var backStack = [];
      var appInput = {};
      var isEmbedded = window.parent !== window;
      var requests = {};
      var nextRequest = 1;
      function requestHost(method, params) {
        return new Promise(function (resolve, reject) {
          var id = nextRequest++;
          requests[id] = { resolve: resolve, reject: reject };
          window.parent.postMessage({ jsonrpc: '2.0', id: id, method: method, params: params }, '*');
        });
      }
      function notifyHost(method) {
        window.parent.postMessage({ jsonrpc: '2.0', method: method, params: {} }, '*');
      }
      if (isEmbedded) {
        window.addEventListener('message', function (event) {
          if (event.source !== window.parent || !event.data || event.data.jsonrpc !== '2.0') return;
          var msg = event.data;
          if (msg.id && requests[msg.id]) {
            var pending = requests[msg.id];
            delete requests[msg.id];
            if (msg.error) pending.reject(new Error(msg.error.message || 'Host request failed.'));
            else pending.resolve(msg.result);
          } else if (msg.method === 'ui/notifications/tool-input') {
            appInput = msg.params.arguments || {};
          } else if (msg.method === 'ui/notifications/tool-result') {
            showResult(msg.params, appInput);
          }
        });
        requestHost('ui/initialize', { appInfo: { name: 'GBrain page viewer', version: '1.0.0' }, appCapabilities: {}, protocolVersion: '2026-01-26' })
          .then(function () { notifyHost('ui/notifications/initialized'); })
          .catch(function (error) { bodyEl.textContent = error.message; });
      }
      var titleEl = document.getElementById('title');
      var bodyEl = document.getElementById('content');

      function asPage(output) {
        if (output && output.structuredContent) return output.structuredContent;
        if (output && Array.isArray(output.content)) {
          for (var i = 0; i < output.content.length; i++) {
            var item = output.content[i];
            if (item.text) { try { return JSON.parse(item.text); } catch (_) {} }
          }
        }
        return output && typeof output === 'object' ? output : null;
      }

      function getPage(slug) {
        if (window.openai && typeof window.openai.callTool === 'function') {
          return window.openai.callTool('get_page', { slug: slug, include_content: true }).then(asPage);
        }
        if (isEmbedded) return requestHost('tools/call', { name: 'get_page', arguments: { slug: slug, include_content: true } }).then(asPage);
        return Promise.reject(new Error('Open this page from an MCP host that supports MCP Apps.'));
      }

      function pageBody(page) {
        var sections = [page['compiled_' + 'truth'], page['time' + 'line']].filter(function (part) {
          return typeof part === 'string' && part.trim();
        });
        return sections.join('\n\n---\n\n') || page.content || '';
      }

      function linkNode(label, target) {
        var anchor = document.createElement('a');
        anchor.textContent = label;
        anchor.href = target;
        anchor.dataset.target = target;
        return anchor;
      }

      function inline(text, parent) {
        var pattern = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]|\[([^\]]+)\]\(([^)]+)\)/g;
        var last = 0;
        var match;
        while ((match = pattern.exec(text))) {
          if (match.index > last) parent.appendChild(document.createTextNode(text.slice(last, match.index)));
          if (match[1]) {
            parent.appendChild(linkNode(match[2] || match[1], resolvePageTarget(match[1].trim(), false)));
          } else {
            var target = match[4].trim();
            if (/^(https?:|mailto:)/i.test(target)) {
              var external = document.createElement('a');
              external.textContent = match[3];
              external.href = target;
              external.rel = 'noopener noreferrer';
              external.target = '_blank';
              parent.appendChild(external);
            } else {
              parent.appendChild(linkNode(match[3], resolvePageTarget(target, true)));
            }
          }
          last = pattern.lastIndex;
        }
        if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
      }

      function renderMarkdown(text) {
        bodyEl.replaceChildren();
        var lines = String(text || '').replace(/\r/g, '').split('\n');
        var i = 0;
        var opening = true;
        while (i < lines.length) {
          var trim = lines[i].trim();
          if (!trim) { i++; continue; }
          if (i === 0 && /^---$/.test(trim)) {
            i++;
            while (i < lines.length && lines[i].trim() !== '---') i++;
            i++;
            continue;
          }
          if (/^<!--\s*timeline\s*-->$/i.test(trim)) { i++; continue; }
          var heading = trim.match(/^(#{1,3})\s+(.+)$/);
          if (opening && heading && heading[1] === '#' && heading[2].trim() === titleEl.textContent.trim()) {
            opening = false;
            i++;
            continue;
          }
          opening = false;
          if (heading) {
            var headingEl = document.createElement('h' + heading[1].length);
            headingEl.id = heading[2].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            inline(heading[2], headingEl);
            bodyEl.appendChild(headingEl);
            i++;
            continue;
          }
          if (/^---+$/.test(trim) || /^\*\s*\*\s*\*$/.test(trim)) {
            bodyEl.appendChild(document.createElement('hr'));
            i++;
            continue;
          }
          if (/^>\s?/.test(trim)) {
            var quote = document.createElement('blockquote');
            var quoteText = document.createElement('p');
            while (i < lines.length && /^\s*>/.test(lines[i])) {
              inline(lines[i].replace(/^\s*>\s?/, ''), quoteText);
              i++;
              if (i < lines.length && /^\s*>/.test(lines[i])) quoteText.appendChild(document.createElement('br'));
            }
            quote.appendChild(quoteText);
            bodyEl.appendChild(quote);
            continue;
          }
          if (/^[-*+]\s+/.test(trim)) {
            var list = document.createElement('ul');
            while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
              var item = document.createElement('li');
              inline(lines[i].replace(/^\s*[-*+]\s+/, ''), item);
              list.appendChild(item);
              i++;
            }
            bodyEl.appendChild(list);
            continue;
          }
          if (/^\d+\.\s+/.test(trim)) {
            var ordered = document.createElement('ol');
            while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
              var orderedItem = document.createElement('li');
              inline(lines[i].replace(/^\s*\d+\.\s+/, ''), orderedItem);
              ordered.appendChild(orderedItem);
              i++;
            }
            bodyEl.appendChild(ordered);
            continue;
          }
          var paragraph = document.createElement('p');
          while (i < lines.length && lines[i].trim() && !/^(#{1,3})\s|^[-*+]\s|^\d+\.\s|^>\s|^<!--\s*timeline/i.test(lines[i].trim())) {
            if (paragraph.childNodes.length) paragraph.appendChild(document.createTextNode(' '));
            inline(lines[i].trim(), paragraph);
            i++;
          }
          bodyEl.appendChild(paragraph);
        }
      }

      function resolvePageTarget(target, relative) {
        var raw = String(target || '').trim();
        var hashAt = raw.indexOf('#');
        var path = hashAt < 0 ? raw : raw.slice(0, hashAt);
        var fragment = hashAt < 0 ? '' : raw.slice(hashAt);
        if (!path) return fragment;
        var segments = relative && !path.startsWith('/') ? current.split('/').slice(0, -1) : [];
        path.replace(/^\//, '').replace(/\.md$/i, '').split('/').forEach(function (segment) {
          if (!segment || segment === '.') return;
          if (segment === '..') segments.pop();
          else segments.push(segment);
        });
        return segments.join('/') + fragment;
      }

      function updatePath(slug) {
        document.getElementById('crumb').textContent = slug;
        var folders = slug.split('/').slice(0, -1).map(function (part) {
          return part.replace(/^\d{4}-\d{2}-\d{2}(?:-|$)/, '');
        }).filter(Boolean);
        document.getElementById('kind').textContent = folders.join(' / ') || 'Knowledge page';
      }

      function open(slug, push) {
        if (!slug) return;
        var parts = slug.split('#');
        var readSlug = parts.shift();
        var fragment = parts.join('#');
        if (!readSlug) {
          var samePageTarget = document.getElementById(fragment);
          if (samePageTarget) samePageTarget.scrollIntoView({ behavior: 'smooth' });
          return;
        }
        if (push && current) backStack.push(current);
        current = readSlug;
        document.getElementById('back').hidden = backStack.length === 0;
        titleEl.textContent = 'Opening…';
        bodyEl.replaceChildren();
        var loading = document.createElement('p');
        loading.className = 'loading';
        loading.textContent = 'Opening page…';
        bodyEl.appendChild(loading);
        getPage(readSlug).then(function (page) {
          if (!page || page.error) throw new Error(page && page.message || 'Page could not be opened.');
          var resolved = page.resolved_slug || page.slug || readSlug;
          current = resolved;
          titleEl.textContent = (page.frontmatter && page.frontmatter.title) || page.title || page.name || resolved.split('/').pop().replace(/[-_]/g, ' ');
          updatePath(resolved);
          renderMarkdown(pageBody(page));
          document.title = titleEl.textContent + ' · GBrain';
          if (fragment) {
            var targetId = fragment.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            var targetNode = document.getElementById(targetId);
            if (targetNode) targetNode.scrollIntoView({ behavior: 'smooth' });
          }
        }).catch(function (error) {
          bodyEl.replaceChildren();
          var notice = document.createElement('p');
          notice.className = 'notice';
          notice.textContent = error.message || 'Page unavailable.';
          bodyEl.appendChild(notice);
        });
      }

      bodyEl.addEventListener('click', function (event) {
        var anchor = event.target.closest('a[data-target]');
        if (anchor) {
          event.preventDefault();
          open(anchor.dataset.target, true);
        }
      });
      document.getElementById('back').addEventListener('click', function () {
        var previous = backStack.pop();
        if (previous) open(previous, false);
        this.hidden = backStack.length === 0;
      });

      function showResult(output, input) {
        var page = asPage(output);
        input = input || {};
        if (typeof input.content === 'string') {
          if (page && page.state === 'committed') {
            current = page.slug || input.slug || current;
            titleEl.textContent = (page.frontmatter && page.frontmatter.title) || page.title || current || 'Page';
            updatePath(current);
            renderMarkdown(input.content);
          } else {
            var notice = document.createElement('p');
            notice.className = 'notice';
            notice.textContent = page && (page.message || page.error) || 'The page write has not been confirmed as committed.';
            bodyEl.replaceChildren(notice);
          }
        } else if (page && !page.error) {
          current = page.slug || input.slug || current;
          titleEl.textContent = (page.frontmatter && page.frontmatter.title) || page.title || page.slug || 'Page';
          updatePath(current);
          renderMarkdown(pageBody(page));
        } else open(input.slug || current, false);
      }
      if (window.openai && window.openai.toolOutput) showResult(window.openai.toolOutput, window.openai.toolInput);
      else if (!isEmbedded) open(current, false);
    })();
  </script>
</body>
</html>`;

export const PAGE_VIEWER_RESOURCE = {
  uri: PAGE_VIEWER_URI,
  name: 'GBrain page viewer',
  description: 'Read a GBrain page and follow links between pages.',
  mimeType: 'text/html;profile=mcp-app',
} as const;

export function pageViewerResource() {
  return { contents: [{ uri: PAGE_VIEWER_URI, mimeType: PAGE_VIEWER_RESOURCE.mimeType, text: PAGE_VIEWER_HTML }] };
}

export function pageViewerToolResult<T extends { content: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: Record<string, unknown> }>(name: string, result: T): T & { structuredContent?: Record<string, unknown> } {
  if (result.isError || !['get_page', 'put_page'].includes(name)) return result;
  if (result.structuredContent) return result;
  try {
    const value: unknown = JSON.parse(result.content.find(item => item.type === 'text')?.text ?? '');
    if (value && typeof value === 'object' && !Array.isArray(value)) return { ...result, structuredContent: value as Record<string, unknown> };
  } catch { /* Preserve the original result if it is not an object. */ }
  return result;
}
