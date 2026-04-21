#!/usr/bin/env node
// gbrain-email-collector — deterministic Gmail → disk grabber for hosted gbrain.
//
// Honors gbrain's stated "code for data, LLMs for judgment" split:
// this is the CODE layer (pull, dedup, filter, link-gen). The JUDGMENT
// layer (who is important, entity extraction, page enrichment) is the
// openclaw agent reading the digests this script writes.
//
// Differences from gbrain's solo-CLI flow:
//   - no interactive browser OAuth (tokens minted by Phoenix)
//   - one identical collector per tenant instead of LLM-authored-per-install
//
// Usage:
//   collector.mjs collect [--since 3d]
//   collector.mjs digest  [--date YYYY-MM-DD]
//
// Env:
//   GBRAIN_HOSTED_URL     e.g. http://host.docker.internal:4300
//   GBRAIN_TENANT_TOKEN   per-tenant bearer (from tenants.mcp_token_encrypted)
//   GBRAIN_TENANT_SLUG    e.g. brain-people-notes-cc6273
//   GBRAIN_DATA_DIR       output root (default /data/email-collector)

import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";

// --- env / config -------------------------------------------------

const HOSTED_URL = requiredEnv("GBRAIN_HOSTED_URL");
const TENANT_TOKEN = requiredEnv("GBRAIN_TENANT_TOKEN");
const TENANT_SLUG = requiredEnv("GBRAIN_TENANT_SLUG");
const DATA_DIR = process.env.GBRAIN_DATA_DIR || "/data/email-collector";
const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1";

function requiredEnv(name) {
  const v = process.env[name];
  if (!v || v === "") {
    console.error(`FATAL: missing env ${name}`);
    process.exit(2);
  }
  return v;
}

// --- noise + signature detection (deterministic) -----------------

const NOISE_PATTERNS = [
  "noreply", "no-reply", "notifications@", "calendar-notification",
  "mailer-daemon", "postmaster", "donotreply", "do-not-reply",
  "bounces@", "alerts@", "updates@"
];

const SIGNATURE_PATTERNS = [
  /docusign/i, /dropbox\s?sign/i, /hellosign/i, /pandadoc/i, /adobesign/i,
  /please\s+sign/i, /signature\s+needed/i, /ready\s+for\s+your\s+signature/i,
  /everyone\s+has\s+signed/i, /you\s+just\s+signed/i
];

function isNoise(from) {
  const f = (from || "").toLowerCase();
  return NOISE_PATTERNS.some(p => f.includes(p));
}

function isSignature(subject, from) {
  const s = subject || "";
  const f = from || "";
  return SIGNATURE_PATTERNS.some(p => p.test(s) || p.test(f));
}

// --- Phoenix token-mint client -----------------------------------

async function phoenix(path) {
  const url = `${HOSTED_URL}/api/tenants/${encodeURIComponent(TENANT_SLUG)}${path}`;
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${TENANT_TOKEN}` }
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`phoenix ${path} → ${res.status}: ${body}`);
  }
  return res.json();
}

async function getAccounts() {
  const { accounts } = await phoenix(`/google/accounts`);
  return accounts || [];
}

async function getAccessToken(account) {
  const resp = await phoenix(`/google/access-token?account=${encodeURIComponent(account)}`);
  return resp.access_token;
}

// --- Gmail API client --------------------------------------------

async function gmail(path, token, params = {}) {
  const url = new URL(`${GMAIL_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      // Google APIs expect repeated query params for list values,
      // not a single comma-joined value. `metadataHeaders=From&metadataHeaders=Subject`.
      for (const item of v) url.searchParams.append(k, String(item));
    } else {
      url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`gmail ${path} → ${res.status}: ${body}`);
  }
  return res.json();
}

async function listMessageIds(token, query, maxResults = Infinity) {
  const ids = [];
  let pageToken;
  let pageCount = 0;
  do {
    const remaining = maxResults - ids.length;
    const pageSize = remaining === Infinity ? 100 : Math.min(remaining, 100);
    const resp = await gmail(`/users/me/messages`, token, {
      q: query,
      maxResults: pageSize,
      pageToken
    });
    for (const m of resp.messages || []) ids.push(m.id);
    pageToken = resp.nextPageToken;
    pageCount++;
    if (pageCount % 5 === 0) console.log(`  [${query}] paginated ${ids.length} ids so far...`);
    if (ids.length >= maxResults) break;
  } while (pageToken);
  return ids;
}

async function fetchMessage(token, id) {
  return gmail(`/users/me/messages/${id}`, token, { format: "metadata",
    metadataHeaders: ["From", "To", "Cc", "Subject", "Date", "Message-ID"] });
}

function header(msg, name) {
  const h = (msg.payload?.headers || []).find(h => h.name.toLowerCase() === name.toLowerCase());
  return h?.value || "";
}

function gmailLink(messageId, account) {
  return `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(account)}#inbox/${messageId}`;
}

// --- state (dedup + pagination) ----------------------------------

async function loadState(account) {
  const path = join(DATA_DIR, "state", `${safe(account)}.json`);
  if (!existsSync(path)) return { knownIds: {}, lastCollect: null };
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return { knownIds: {}, lastCollect: null };
  }
}

async function saveState(account, state) {
  const path = join(DATA_DIR, "state", `${safe(account)}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state, null, 2));
}

function safe(s) { return s.replace(/[^a-z0-9@._-]/gi, "_"); }

// --- COLLECT ------------------------------------------------------

async function collect(sinceArg) {
  const since = parseSince(sinceArg || "3d");
  const accounts = await getAccounts();
  if (accounts.length === 0) {
    console.log("no google accounts connected");
    return;
  }

  const summary = [];
  for (const account of accounts) {
    try {
      let token = await getAccessToken(account);
      const query = `newer_than:${since}`;
      // No cap: for a 2-month backfill we want every message in the window.
      const ids = await listMessageIds(token, query);
      console.log(`[${account}] ${ids.length} messages for query "${query}"`);

      const state = await loadState(account);
      const records = [];
      let fresh = 0;
      let processed = 0;

      const fetchWithRefresh = async (id, extra = {}) => {
        try {
          return await fetchMessage(token, id);
        } catch (err) {
          // Access tokens expire after ~1hr. A long backfill can blow past
          // that. On 401 or "Invalid Credentials", re-mint and retry once.
          if (/401|Invalid Credentials|invalid_grant/i.test(err.message)) {
            console.log(`  [${account}] token expired, re-minting`);
            token = await getAccessToken(account);
            return await fetchMessage(token, id);
          }
          throw err;
        }
      };

      for (const id of ids) {
        if (state.knownIds[id]) continue;
        const msg = await fetchWithRefresh(id);
        const record = buildRecord(msg, account);
        records.push(record);
        state.knownIds[id] = { collected_at: new Date().toISOString(), subject: record.subject };
        fresh++;
        processed++;
        if (processed % 100 === 0) {
          console.log(`  [${account}] fetched ${processed}/${ids.length} messages...`);
          // Incremental save so a crash mid-backfill doesn't lose everything.
          await saveState(account, state);
        }
      }

      // Also pull sent mail in the window — tells the agent who already got replies.
      const sentIds = await listMessageIds(token, `from:${account} ${query}`);
      for (const id of sentIds) {
        if (state.knownIds[id]) continue;
        const msg = await fetchWithRefresh(id);
        const record = buildRecord(msg, account, { is_sent: true });
        records.push(record);
        state.knownIds[id] = { collected_at: new Date().toISOString(), sent: true };
        fresh++;
      }

      state.lastCollect = new Date().toISOString();
      await saveState(account, state);
      await writeMessages(account, records);

      summary.push(`  [${account}] ${fresh} new, ${ids.length + sentIds.length} scanned`);
    } catch (err) {
      summary.push(`  [${account}] ERROR: ${err.message}`);
    }
  }

  console.log("\nCollection complete:\n" + summary.join("\n"));
}

function buildRecord(msg, account, extra = {}) {
  const subject = header(msg, "Subject");
  const from = header(msg, "From");
  const to = header(msg, "To");
  const date = header(msg, "Date");
  const snippet = msg.snippet || "";

  return {
    id: msg.id,
    threadId: msg.threadId,
    internalDate: msg.internalDate,
    account,
    from,
    to,
    subject,
    date,
    snippet,
    link: gmailLink(msg.id, account),
    labels: msg.labelIds || [],
    is_noise: isNoise(from),
    is_signature: isSignature(subject, from),
    is_sent: extra.is_sent || false,
    collected_at: new Date().toISOString()
  };
}

async function writeMessages(account, records) {
  if (records.length === 0) return;

  // Bucket records by the MESSAGE'S date, not collection date. Otherwise a
  // 3-month backfill dumps 90 days of email into a single file and the
  // enrichment agent has to process them as one massive digest (context
  // explodes, nothing works). Grouping by message date means every day gets
  // its own file and its own digest, matching how users think about email.
  const byDate = {};
  for (const r of records) {
    const key = messageDateKey(r);
    (byDate[key] ||= []).push(r);
  }

  for (const [date, dateRecords] of Object.entries(byDate)) {
    const path = join(DATA_DIR, "messages", date, `${safe(account)}.json`);
    await mkdir(dirname(path), { recursive: true });

    let existing = [];
    if (existsSync(path)) {
      try { existing = JSON.parse(await readFile(path, "utf8")); } catch {}
    }
    // Dedupe by id in case a message shifted timezones across runs.
    const seen = new Set(existing.map(e => e.id));
    const added = dateRecords.filter(r => !seen.has(r.id));
    const combined = [...existing, ...added];
    await writeFile(path, JSON.stringify(combined, null, 2));
    console.log(`  wrote ${combined.length} total records (${added.length} new) → ${path}`);
  }
}

function messageDateKey(record) {
  // Prefer Gmail internalDate when we have it — it's UTC milliseconds.
  // Fall back to the Date header, which can be weird but is usually fine.
  if (record.internalDate) {
    return new Date(Number(record.internalDate)).toISOString().slice(0, 10);
  }
  if (record.date) {
    const parsed = new Date(record.date);
    if (!isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  }
  // Last resort — shouldn't happen but don't crash the whole run.
  return new Date().toISOString().slice(0, 10);
}

function parseSince(s) {
  // gbrain-style `newer_than:` expects Nd/Nm/Ny. Reject typos loudly rather
  // than silently defaulting — silent defaults hide misconfig.
  if (s === undefined || s === null) return "3d";
  if (/^\d+[dmy]$/.test(s)) return s;
  throw new Error(`invalid --since value: "${s}" (expected e.g. 3d, 1m, 1y)`);
}

// --- DIGEST -------------------------------------------------------

async function digest(dateArg) {
  // If no date given, render digests for EVERY day that has messages but
  // doesn't yet have a digest. This is what the 30-min steady-state loop
  // (and the first-boot backfill) wants — "produce digests for whatever
  // messages are new on disk." A specific --date produces only that day's.
  const messagesRoot = join(DATA_DIR, "messages");
  if (!existsSync(messagesRoot)) {
    console.log("no messages root directory");
    return;
  }

  let dates;
  if (dateArg) {
    dates = [dateArg];
  } else {
    dates = (await readdir(messagesRoot)).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  }

  for (const date of dates) {
    await digestOneDay(date);
  }
}

async function digestOneDay(date) {
  const messagesDir = join(DATA_DIR, "messages", date);
  if (!existsSync(messagesDir)) {
    console.log(`no messages for ${date}`);
    return;
  }

  const files = await readdir(messagesDir);
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const account = file.replace(/\.json$/, "");
    const records = JSON.parse(await readFile(join(messagesDir, file), "utf8"));
    const md = renderDigest(account, date, records);

    const outPath = join(DATA_DIR, "digests", date, `${account}.md`);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, md);
    console.log(`  wrote digest → ${outPath}`);
  }
}

function renderDigest(account, date, records) {
  const signatures = records.filter(r => r.is_signature && !r.is_sent);
  const triage = records.filter(r => !r.is_signature && !r.is_noise && !r.is_sent);
  const noise = records.filter(r => r.is_noise);
  const sent = records.filter(r => r.is_sent);

  const lines = [];
  lines.push(`# Digest — ${account} — ${date}`);
  lines.push("");
  lines.push(`Account: ${account}`);
  lines.push(`Date: ${date}`);
  lines.push(`Totals: ${records.length} messages (${triage.length} triage, ${signatures.length} signatures, ${noise.length} noise, ${sent.length} sent)`);
  lines.push("");

  if (signatures.length) {
    lines.push("## Signatures pending");
    lines.push("");
    for (const r of signatures) lines.push(formatEntry(r));
    lines.push("");
  }

  if (triage.length) {
    lines.push("## Triage");
    lines.push("");
    for (const r of triage) lines.push(formatEntry(r));
    lines.push("");
  }

  if (sent.length) {
    lines.push("## Sent (you already replied)");
    lines.push("");
    for (const r of sent) lines.push(formatEntry(r));
    lines.push("");
  }

  if (noise.length) {
    lines.push("## Noise (filtered)");
    lines.push("");
    for (const r of noise) lines.push(`- ${r.subject} — _${r.from}_`);
    lines.push("");
  }

  return lines.join("\n");
}

function formatEntry(r) {
  return [
    `### ${r.subject || "(no subject)"}`,
    ``,
    `- **From:** ${r.from}`,
    `- **Date:** ${r.date}`,
    `- **Snippet:** ${r.snippet.slice(0, 300)}${r.snippet.length > 300 ? "…" : ""}`,
    `- [Open in Gmail](${r.link})`,
    ``
  ].join("\n");
}

// --- entry --------------------------------------------------------

const [cmd, ...rest] = process.argv.slice(2);
const args = Object.fromEntries(
  rest.reduce((acc, cur, i, arr) => {
    if (cur.startsWith("--")) acc.push([cur.slice(2), arr[i + 1]]);
    return acc;
  }, [])
);

try {
  if (cmd === "collect") await collect(args.since);
  else if (cmd === "digest") await digest(args.date);
  else {
    console.error(`usage: collector.mjs collect [--since 3d] | digest [--date YYYY-MM-DD]`);
    process.exit(1);
  }
} catch (err) {
  console.error(`FATAL: ${err.message}`);
  process.exit(1);
}
