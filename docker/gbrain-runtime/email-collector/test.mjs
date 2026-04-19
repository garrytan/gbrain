#!/usr/bin/env node
// Minimal self-test for the pure-function layer of the collector.
// No external framework — run with: node test.mjs

import assert from "node:assert/strict";

// Re-declare the pure helpers here to avoid loading collector.mjs's
// top-level env requirements. Keep these in sync with collector.mjs.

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

function parseSince(s) {
  if (s === undefined || s === null) return "3d";
  if (/^\d+[dmy]$/.test(s)) return s;
  throw new Error(`invalid --since value: "${s}" (expected e.g. 3d, 1m, 1y)`);
}

// --- tests --------------------------------------------------------

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (err) { console.log(`  ✗ ${name}\n      ${err.message}`); failed++; }
}

console.log("noise detection:");
t("flags noreply@", () => assert.equal(isNoise("Stripe <noreply@stripe.com>"), true));
t("flags notifications@", () => assert.equal(isNoise("notifications@slack.com"), true));
t("ignores case", () => assert.equal(isNoise("NOREPLY@X.com"), true));
t("lets real people through", () => assert.equal(isNoise("alice@example.com"), false));
t("tolerates empty", () => assert.equal(isNoise(""), false));
t("tolerates null", () => assert.equal(isNoise(null), false));

console.log("\nsignature detection:");
t("matches docusign in from", () => assert.equal(isSignature("Contract", "DocuSign <dse@docusign.net>"), true));
t("matches 'please sign' in subject", () => assert.equal(isSignature("Please sign the MSA", "legal@x.com"), true));
t("ignores normal email", () => assert.equal(isSignature("lunch?", "alice@example.com"), false));
t("matches 'ready for your signature'", () => assert.equal(isSignature("Ready for your signature", "hs@hellosign.com"), true));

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

console.log("\nparseSince:");
t("default when undefined", () => assert.equal(parseSince(undefined), "3d"));
t("accepts 3d", () => assert.equal(parseSince("3d"), "3d"));
t("accepts 1m", () => assert.equal(parseSince("1m"), "1m"));
t("accepts 1y", () => assert.equal(parseSince("1y"), "1y"));
t("rejects typo", () => assert.throws(() => parseSince("3days"), /invalid/));
t("rejects empty string", () => assert.throws(() => parseSince(""), /invalid/));
t("rejects letters only", () => assert.throws(() => parseSince("abc"), /invalid/));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
