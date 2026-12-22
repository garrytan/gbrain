---
name: publish
description: Share brain pages as beautiful password-protected HTML with zero LLM calls
triggers:
  - "share this page"
  - "publish page"
  - "create shareable link"
tools:
  - get_page
  - search
mutating: false
when_to_use: "Use when the user asks: \"share this page\", \"publish page\", \"create shareable link\"."
---

# Publish Skill

Share brain pages as beautiful, self-contained HTML documents. Optionally
password-protected with client-side AES-256-GCM encryption. No server needed.

This is a **code + skill pair**: the deterministic code (`gbrain publish`) does
the stripping, encrypting, and HTML generation. This skill tells you when and
how to use it. See [Thin Harness, Fat Skills](https://x.com/garrytan/status/2042925773300908103)
for the architecture philosophy.

## Contract

- Published HTML is fully self-contained: no external dependencies, no server needed.
- All private metadata (frontmatter, source citations, confirmation numbers, brain cross-links, timeline, facts and takes fences, HTML comments) is stripped before publishing.
- Password protection uses AES-256-GCM with PBKDF2 key derivation; plaintext never appears in the encrypted HTML file.
- Default is always encrypted unless the user explicitly requests "open", "no password", or "public".
- External URLs (`https://...`) are preserved; only internal brain paths are stripped.

## When to Publish

- User asks to share a brain page, create a shareable link, or says "give me a page"
- User wants to send a deal memo, person briefing, or research to someone external
- User asks to publish a data room analysis or trip plan
- Any time brain content needs to leave the brain without exposing the whole system

## Default: ALWAYS ENCRYPT

Brain content is private. Default to password-protected unless the user explicitly
says "open", "no password", or "public".

If no password is specified, auto-generate one. Share the password via a different
channel than the URL.

**Never write the password into the chat**, not in the summary and not later: chats
are saved and can be archived. See "Giving the user the password".

## Quick Reference

```bash
# Basic publish (outputs local HTML file)
gbrain publish brain/companies/acme.md

# Password protected: the generated password goes into a file only the user's account can read
install -m 600 /dev/null ~/acme-password.txt
gbrain publish brain/companies/acme.md --password --out ~/Desktop/acme.html 2> ~/acme-password.txt

# Custom title
gbrain publish brain/companies/acme.md --title "Acme -- Deal Analysis"

# Custom output path
gbrain publish brain/companies/acme.md --out /tmp/acme-share.html

# Stripped markdown for another renderer (brain-pdf uses this)
gbrain publish brain/companies/acme.md --markdown --out /tmp/acme-clean.md
```

## Giving the user the password

`gbrain publish --password` prints a generated password to stderr. Run without the
`2>` above, it lands in your own transcript.

1. Run the two commands above. Keep the password file out of the brain folder and
   away from the HTML file, so it is never committed, uploaded or shared with it.
2. Exit code 0: tell the user the path of the password file and don't open it. They
   open it themselves, pass the password on, then delete the file.
3. Any other exit code: nothing was published. The error is in that file, and a
   password printed there opens nothing. Show the error with
   `grep -v '^Password: ' ~/acme-password.txt`.

- **The user can't open files on this machine:** ask how they want to receive the
  password before you publish.
- **The user wants their own password:** they run `gbrain publish` with
  `--password "..."` in their own terminal. If they already wrote it to you, use it
  and don't repeat it.

## What Gets Stripped

The publish command automatically removes all private/internal data:

| Stripped | Example | Why |
|---------|---------|-----|
| YAML frontmatter | `title:`, `type:`, `tags:` | Internal metadata |
| `[Source: ...]` citations | All formats | Provenance is internal |
| Confirmation numbers | `ABC123DEF` -> "on file" | PII/booking data |
| Brain cross-links | `[Jane](../people/jane.md)` -> `Jane` | Internal paths |
| Timeline section | From the first `## Timeline` / `## History` heading (any level, with or without a `---` above it) or timeline sentinel to the end of the page | Raw evidence log |
| gbrain fences | `## Facts` / `## Takes` blocks and other `<!-- gbrain:...:begin -->` blocks | Private fact rows, internal structure |
| HTML comments | `<!-- note -->` | Hidden, never meant to be read |
| "See also" lines | Internal references | Brain navigation |

**Preserved:** external URLs (`https://...`), all other content.

Stripping fails closed: anything after a section that never closes (a fence or comment with no end marker) is dropped too, and a page whose frontmatter never closes is refused. A guest page saved from `gbrain get` keeps its `[outside guest · …]` warning line above the frontmatter; publish drops that line and strips the frontmatter as usual. Any other text above frontmatter in the first five non-blank lines (the quote fence a paged `gbrain get` prints) is refused with `invalid_frontmatter`: save the page with plain `gbrain get <slug>` or delete those lines. An early horizontal rule followed by `- Label: value` items or a sentence YAML reads as a key and value is refused the same way: reword those lines or move the rule. An `--out` that names the page itself (same path, link or case variant) is refused with `invalid_params` and writes nothing. Publish whole pages only: a `gbrain get --lines` slice that starts below the opening `---` holds frontmatter keys publish cannot recognize. Read the output before sharing when a page has a prose `History` section: it is dropped with everything after it.

## Sharing Workflows

### Option A: Local file (simplest)

```bash
install -m 600 /dev/null ~/jane-briefing-password.txt
gbrain publish brain/people/jane-doe.md --password --out ~/Desktop/jane-briefing.html 2> ~/jane-briefing-password.txt
```

Share the HTML file via email, Slack, Airdrop. The user shares the password separately.

### Option B: Upload to cloud storage

```bash
# Publish locally first
install -m 600 /dev/null ~/acme-password.txt
gbrain publish brain/companies/acme.md --password --out /tmp/acme.html 2> ~/acme-password.txt

# Upload to Supabase Storage
gbrain files upload /tmp/acme.html --page shares/acme

# Get a signed URL (1-hour expiry)
gbrain files signed-url shares/acme/acme.html
```

Share the signed URL. The user shares the password through another channel. URL expires in 1 hour. Re-generate as needed.

### Option C: Static hosting (Render, Netlify, S3)

Upload the HTML file to any static hosting service. The file is self-contained,
no server logic needed. Password-protected files work entirely client-side via
Web Crypto API.

### Option D: GitHub Pages / Gist

```bash
gbrain publish brain/trips/japan-2026.md --out trip.html
# Upload to a GitHub Gist or Pages repo
```

## Password Protection Details

- **Algorithm:** AES-256-GCM
- **Key derivation:** PBKDF2 with 600K iterations, SHA-256 (v2 envelope; legacy 100K payloads remain supported)
- **Salt:** Random 16 bytes per encryption
- **IV:** Random 12 bytes per encryption
- **Decryption:** Client-side via Web Crypto API (SubtleCrypto)
- **No server auth needed** -- the HTML file is self-contained
- **"Remember on this device"** -- saves password in localStorage

When encrypted, the published HTML contains ONLY ciphertext. The plaintext is
not present anywhere in the file.

## Updating a Published Page

Re-run the publish commands with the same output path:
```bash
install -m 600 /dev/null ~/acme-password.txt
gbrain publish brain/companies/acme.md --password --out shares/acme.html 2> ~/acme-password.txt
```

Same file, same URL (if hosted), updated content, new password. To keep the old
password, the user runs it in their own terminal with `--password "..."`.

## Revoking Access

Delete the file. If using signed URLs, the URL expires automatically (1 hour).
If using static hosting, remove the file from the host.

## When it fails

Follow the [agent operator protocol](../conventions/agent-operator-protocol.md) for any gbrain error `code`, exit code, `[AGENT]` block or notice block. Specific to this skill:

- The source page returns `page_not_found`: resolve the real slug first; never publish a guessed page.
- `gbrain files upload` / `gbrain files signed-url` fails (storage not configured, `bucket_not_found`): tell the user publishing needs storage and run `gbrain doctor --json`; do not paste private page content instead.

## Anti-Patterns

- **Publishing without encryption.** Brain content is private. Default to password-protected unless the user explicitly says "open", "no password", or "public".
- **Repeating the password.** Say whether the file is encrypted and where the password file is, never the password.
- **Sharing password and URL in the same channel.** Always share the password via a different channel than the URL for security.
- **Assuming the user wants raw markdown.** The publish command produces beautiful HTML. Don't copy-paste markdown when `gbrain publish` exists.
- **Including internal metadata.** Never manually share content that contains frontmatter, source citations, or timeline sections. Let the publish command strip it.

## Output Format

```
PUBLISHED: [page title]
========================

File: [output path]
Encrypted: [yes (AES-256-GCM) / no]
Size: [file size]

Share the file via: [email / Slack / Airdrop / cloud upload]
```

For an encrypted file with a generated password, add one line under the block: where
the password file is, and that the user shares it through another channel. Never the
password itself.

## Tools Used

- `gbrain publish` -- deterministic HTML generation (no LLM calls)
- `gbrain files upload` -- upload to cloud storage (optional)
- `gbrain files signed-url` -- generate access links (optional)
