#!/usr/bin/env node
// Self-test for the collector. Imports real exports from collector.mjs
// where possible (env reads are lazy so import is safe) and re-declares
// a few pure helpers locally for the noise/signature patterns (those
// live inline in the CLI; the re-declaration doubles as a spec snapshot).
//
// Run with: node test.mjs

import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { mkdtempSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  messageDateKey,
  bucketByDate,
  fetchWithRefresh,
  isAuthError,
  writeMessages,
  parseSince,
} from "./collector.mjs";

// --- pure-function tests (legacy re-declarations) -----------------

const NOISE_PATTERNS = [
  "noreply", "no-reply", "notifications@", "calendar-notification",
  "mailer-daemon", "postmaster", "donotreply", "do-not-reply",
  "bounces@", "alerts@", "updates@"
];

const SIGNATURE_PATTERNS = [
  /docusign/i, /dropbox\s?sign/i, /hellosign/i, /pandadoc/i, /adobesign/i,
  /please\s+sign/i, /signature\s+needed/i, /ready\s+for\s+your\s+signature/i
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

function gmailLink(messageId, account) {
  return `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(account)}#inbox/${messageId}`;
}

// --- runner -------------------------------------------------------

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (err) { console.log(`  ✗ ${name}\n      ${err.message}`); failed++; }
}
async function ta(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (err) { console.log(`  ✗ ${name}\n      ${err.message}`); failed++; }
}

// --- noise detection ---------------------------------------------

console.log("noise detection:");
t("flags noreply@", () => assert.equal(isNoise("Stripe <noreply@stripe.com>"), true));
t("flags notifications@", () => assert.equal(isNoise("notifications@slack.com"), true));
t("ignores case", () => assert.equal(isNoise("NOREPLY@X.com"), true));
t("lets real people through", () => assert.equal(isNoise("alice@example.com"), false));
t("tolerates empty", () => assert.equal(isNoise(""), false));
t("tolerates null", () => assert.equal(isNoise(null), false));

// --- signature detection -----------------------------------------

console.log("\nsignature detection:");
t("matches docusign in from", () => assert.equal(isSignature("Contract", "DocuSign <dse@docusign.net>"), true));
t("matches 'please sign' in subject", () => assert.equal(isSignature("Please sign the MSA", "legal@x.com"), true));
t("ignores normal email", () => assert.equal(isSignature("lunch?", "alice@example.com"), false));
t("matches 'ready for your signature'", () => assert.equal(isSignature("Ready for your signature", "hs@hellosign.com"), true));

// --- gmail link --------------------------------------------------

console.log("\ngmail link generation:");
t("embeds authuser so link opens correct account", () => {
  const link = gmailLink("18abc", "jamison@garryslist.org");
  assert.match(link, /authuser=jamison%40garryslist\.org/);
  assert.match(link, /#inbox\/18abc$/);
});
t("url-encodes account email", () => {
  const link = gmailLink("id1", "a+b@x.com");
  assert.match(link, /a%2Bb%40x\.com/);
});

// --- parseSince (imported) ---------------------------------------

console.log("\nparseSince:");
t("default when undefined", () => assert.equal(parseSince(undefined), "3d"));
t("accepts 3d", () => assert.equal(parseSince("3d"), "3d"));
t("accepts 1m", () => assert.equal(parseSince("1m"), "1m"));
t("accepts 1y", () => assert.equal(parseSince("1y"), "1y"));
t("rejects typo", () => assert.throws(() => parseSince("3days"), /invalid/));
t("rejects empty string", () => assert.throws(() => parseSince(""), /invalid/));
t("rejects letters only", () => assert.throws(() => parseSince("abc"), /invalid/));

// --- messageDateKey (imported) -----------------------------------

console.log("\nmessageDateKey (buckets messages by their own date, not collection date):");
t("uses internalDate when present (ms since epoch, UTC)", () => {
  const ts = Date.UTC(2026, 2, 15, 12, 0, 0);
  assert.equal(messageDateKey({ internalDate: String(ts) }), "2026-03-15");
});
t("internalDate as a number also works", () => {
  const ts = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(messageDateKey({ internalDate: ts }), "2026-01-01");
});
t("falls back to Date header when internalDate missing", () => {
  assert.equal(messageDateKey({ date: "Thu, 20 Feb 2026 14:03:00 -0800" }), "2026-02-20");
});
t("falls back to today on unparseable date", () => {
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(messageDateKey({ date: "garbage" }), today);
});
t("falls back to today when nothing provided", () => {
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(messageDateKey({}), today);
});

// --- bucketByDate (imported) -------------------------------------

console.log("\nbucketByDate:");
t("groups records by message date", () => {
  const ts1 = Date.UTC(2026, 1, 20, 12);
  const ts2 = Date.UTC(2026, 1, 20, 18);
  const ts3 = Date.UTC(2026, 1, 21, 9);
  const records = [
    { id: "a", internalDate: String(ts1) },
    { id: "b", internalDate: String(ts2) },
    { id: "c", internalDate: String(ts3) },
  ];
  const buckets = bucketByDate(records);
  assert.deepEqual(Object.keys(buckets).sort(), ["2026-02-20", "2026-02-21"]);
  assert.equal(buckets["2026-02-20"].length, 2);
  assert.equal(buckets["2026-02-21"].length, 1);
  assert.equal(buckets["2026-02-20"][0].id, "a");
});
t("empty input returns empty object", () => {
  assert.deepEqual(bucketByDate([]), {});
});

// --- isAuthError (imported) --------------------------------------

console.log("\nisAuthError:");
t("detects 401 in message", () => assert.equal(isAuthError(new Error("gmail /users/me/... → 401: foo")), true));
t("detects Invalid Credentials", () => assert.equal(isAuthError(new Error("Invalid Credentials")), true));
t("detects invalid_grant", () => assert.equal(isAuthError(new Error("invalid_grant: too old")), true));
t("not auth error for 500", () => assert.equal(isAuthError(new Error("500 Server Error")), false));
t("not auth error for network timeout", () => assert.equal(isAuthError(new Error("ETIMEDOUT")), false));
t("tolerates null", () => assert.equal(isAuthError(null), false));
t("tolerates undefined message", () => assert.equal(isAuthError({}), false));

// --- fetchWithRefresh (imported) ---------------------------------

console.log("\nfetchWithRefresh (401 re-mint path):");

await ta("happy path: no auth error, returns fetcher's result directly", async () => {
  let calls = 0;
  const fetcher = async (token, id) => {
    calls++;
    assert.equal(token, "T1");
    return { id, ok: true };
  };
  const refresher = async () => { throw new Error("should not be called"); };
  const holder = { token: "T1" };
  const got = await fetchWithRefresh("msg-1", holder, refresher, fetcher);
  assert.deepEqual(got, { id: "msg-1", ok: true });
  assert.equal(calls, 1);
  assert.equal(holder.token, "T1");
});

await ta("401 on first call → refresher called → retry with new token → success", async () => {
  let fetcherCalls = 0;
  const fetcher = async (token, id) => {
    fetcherCalls++;
    if (token === "T1") throw new Error("gmail → 401: token expired");
    return { id, ok: true, tokenUsed: token };
  };
  let refresherCalls = 0;
  const refresher = async () => {
    refresherCalls++;
    return "T2";
  };
  const holder = { token: "T1" };
  const got = await fetchWithRefresh("msg-2", holder, refresher, fetcher);
  assert.equal(fetcherCalls, 2);
  assert.equal(refresherCalls, 1);
  assert.equal(holder.token, "T2");
  assert.equal(got.tokenUsed, "T2");
});

await ta("non-auth error surfaces unchanged (no refresh attempted)", async () => {
  let fetcherCalls = 0;
  const fetcher = async () => {
    fetcherCalls++;
    throw new Error("500 Server Error");
  };
  let refresherCalls = 0;
  const refresher = async () => { refresherCalls++; return "T-never"; };
  const holder = { token: "T1" };
  await assert.rejects(
    fetchWithRefresh("msg-3", holder, refresher, fetcher),
    /500 Server Error/
  );
  assert.equal(fetcherCalls, 1);
  assert.equal(refresherCalls, 0);
  assert.equal(holder.token, "T1");
});

await ta("retry also fails → propagates, no infinite loop", async () => {
  let fetcherCalls = 0;
  const fetcher = async () => {
    fetcherCalls++;
    throw new Error("401 Unauthorized");
  };
  const refresher = async () => "T2";
  const holder = { token: "T1" };
  await assert.rejects(
    fetchWithRefresh("msg-4", holder, refresher, fetcher),
    /401 Unauthorized/
  );
  assert.equal(fetcherCalls, 2); // exactly one retry
});

// --- writeMessages (imported) — disk integration ----------------

console.log("\nwriteMessages (integration: disk layout, per-day bucketing, dedup):");

await ta("writes one file per message-date; records grouped correctly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "collector-test-"));
  process.env.GBRAIN_DATA_DIR = dir;

  const feb20 = String(Date.UTC(2026, 1, 20, 12));
  const feb21 = String(Date.UTC(2026, 1, 21, 9));
  const records = [
    { id: "m1", internalDate: feb20, subject: "hi", from: "a@x.com" },
    { id: "m2", internalDate: feb20, subject: "hello", from: "b@x.com" },
    { id: "m3", internalDate: feb21, subject: "yo", from: "c@x.com" },
  ];

  await writeMessages("test@account.com", records);

  const path20 = join(dir, "messages", "2026-02-20", "test@account.com.json");
  const path21 = join(dir, "messages", "2026-02-21", "test@account.com.json");
  assert.equal(existsSync(path20), true, "2026-02-20 file should exist");
  assert.equal(existsSync(path21), true, "2026-02-21 file should exist");

  const feb20Records = JSON.parse(await readFile(path20, "utf8"));
  const feb21Records = JSON.parse(await readFile(path21, "utf8"));
  assert.equal(feb20Records.length, 2);
  assert.equal(feb21Records.length, 1);
  assert.equal(feb21Records[0].id, "m3");

  await rm(dir, { recursive: true, force: true });
});

await ta("rerun with same records dedupes by id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "collector-test-"));
  process.env.GBRAIN_DATA_DIR = dir;

  const ts = String(Date.UTC(2026, 1, 20, 12));
  const records = [{ id: "only", internalDate: ts, subject: "hi", from: "a@x.com" }];

  await writeMessages("test@account.com", records);
  await writeMessages("test@account.com", records);

  const path = join(dir, "messages", "2026-02-20", "test@account.com.json");
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.length, 1);

  await rm(dir, { recursive: true, force: true });
});

await ta("rerun with new record on same day appends without losing old ones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "collector-test-"));
  process.env.GBRAIN_DATA_DIR = dir;

  const ts = String(Date.UTC(2026, 1, 20, 12));
  await writeMessages("acct@x.com", [
    { id: "old", internalDate: ts, subject: "old", from: "a@x.com" },
  ]);
  await writeMessages("acct@x.com", [
    { id: "old", internalDate: ts, subject: "old", from: "a@x.com" },
    { id: "new", internalDate: ts, subject: "new", from: "b@x.com" },
  ]);

  const path = join(dir, "messages", "2026-02-20", "acct@x.com.json");
  const saved = JSON.parse(await readFile(path, "utf8"));
  const ids = saved.map(r => r.id).sort();
  assert.deepEqual(ids, ["new", "old"]);

  await rm(dir, { recursive: true, force: true });
});

await ta("empty input is a no-op (no file created)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "collector-test-"));
  process.env.GBRAIN_DATA_DIR = dir;

  await writeMessages("acct@x.com", []);

  assert.equal(existsSync(join(dir, "messages")), false);

  await rm(dir, { recursive: true, force: true });
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
