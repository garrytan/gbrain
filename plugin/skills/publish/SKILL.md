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
- Private metadata (frontmatter, source citations, brain cross-links, timeline, facts and takes fences, HTML comments) is stripped before publishing.
- Booking codes labelled "confirmation" or "conf" are masked by pattern, and a line whose code cannot be masked for certain stops the command. Codes under other labels are not recognized, and body text is not otherwise inspected: read the copy before sharing it.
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

## Quick Reference

```bash
# Basic publish (outputs local HTML file)
gbrain publish brain/companies/acme.md

# Password protected (auto-generate password)
gbrain publish brain/companies/acme.md --password

# Password protected (specific password)
gbrain publish brain/companies/acme.md --password "secret123"

# Custom title
gbrain publish brain/companies/acme.md --password --title "Acme -- Deal Analysis"

# Custom output path
gbrain publish brain/companies/acme.md --out /tmp/acme-share.html

# Stripped markdown for another renderer (brain-pdf uses this)
gbrain publish brain/companies/acme.md --markdown --out /tmp/acme-clean.md
```

## What Gets Stripped

The publish command removes these parts of a page:

| Stripped | Example | Why |
|---------|---------|-----|
| YAML frontmatter | `title:`, `type:`, `tags:` | Internal metadata |
| `[Source: ...]` citations | All formats | Provenance is internal |
| Booking codes labelled "confirmation" or "conf" | `Confirmation number: ABC123DEF` -> `Confirmation number: on file` | Booking access; see "Booking codes" below for what is missed |
| Brain cross-links | `[Jane](../people/jane.md)` -> `Jane` | Internal paths |
| Timeline section | From the first `## Timeline` / `## History` heading (any level, with or without a `---` above it) or timeline sentinel to the end of the page | Raw evidence log |
| gbrain fences | `## Facts` / `## Takes` blocks and other `<!-- gbrain:...:begin -->` blocks | Private fact rows, internal structure |
| HTML comments | `<!-- note -->` | Hidden, never meant to be read |
| "See also" lines | Internal references | Brain navigation |

**Preserved:** external URLs (`https://...`), all other content.

Stripping fails closed: anything after a section that never closes (a fence or comment with no end marker) is dropped too, and a page whose frontmatter never closes is refused. A guest page saved from `gbrain get` keeps its `[outside guest · …]` warning line above the frontmatter; publish drops that line and strips the frontmatter as usual. Any other text above frontmatter in the first five non-blank lines (the quote fence a paged `gbrain get` prints) is refused with `invalid_frontmatter`: save the page with plain `gbrain get <slug>` or delete those lines. An early horizontal rule followed by `- Label: value` items or a sentence YAML reads as a key and value is refused the same way: reword those lines or move the rule. An `--out` that names the page itself (same path, link or case variant) is refused with `invalid_params` and writes nothing. Publish whole pages only: a `gbrain get --lines` slice that starts below the opening `---` holds frontmatter keys publish cannot recognize. Read the output before sharing when a page has a prose `History` section: it is dropped with everything after it.

### Booking codes

Publish masks a code after "confirmation" or "conf", with or without "number", "code" or "no.", in bold, in backticks, in a table, on the next line, or split by hyphens or spaces.

- **It stops when it is not certain,** which includes ordinary sentences with a number near the word ("confirmation that the 1200 seats are fine"). That includes a link that may hold the code, and a masked code that appears again elsewhere on the page. A line that looks like a booking confirmation but whose code it cannot tell apart is named by number (`confirmation_required`, exit 3), and nothing is written. Show the user those lines. Remove the code and publish again, or pass `--publish-anyway` only after the user has seen the lines and agreed; that run lists them again.
- **It does not catch everything.** It misses codes under other labels ("PNR", "locator", "booking reference", "order", "ticket"), codes in a sentence that never says "confirmation" or "conf", a code far from the label (another paragraph, or more than 20 words along the line), codes in images or in a comma-separated table, codes under four characters, a code that also reads as a date, a year, a price or "3 nights", and codes written like a word ("Confirmation: Qxkrtm", or "confirmation qxkrtm" with no colon).
- **Copies published before this was fixed keep what they show.** Publish keeps no list of copies. In a folder that holds them, `grep -l "on file" *.html *.md` names the unprotected ones to check; open a password-protected one with its password. Publishing the page again with the same `--out` replaces that file. A copy already sent or uploaded has to be replaced where it is.

**Read the copy before you share it**, above all for trip and booking pages.

## Sharing Workflows

### Option A: Local file (simplest)

```bash
gbrain publish brain/people/jane-doe.md --password --out ~/Desktop/jane-briefing.html
```

Share the HTML file via email, Slack, Airdrop. Share the password separately.

### Option B: Upload to cloud storage

```bash
# Publish locally first
gbrain publish brain/companies/acme.md --password "secret" --out /tmp/acme.html

# Upload to Supabase Storage
gbrain files upload /tmp/acme.html --page shares/acme

# Get a signed URL (1-hour expiry)
gbrain files signed-url shares/acme/acme.html
```

Share the signed URL + password. URL expires in 1 hour. Re-generate as needed.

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

Re-run the publish command with the same output path:
```bash
gbrain publish brain/companies/acme.md --password "same-password" --out shares/acme.html
```

Same file, same URL (if hosted), updated content.

## Revoking Access

Delete the file. If using signed URLs, the URL expires automatically (1 hour).
If using static hosting, remove the file from the host.

## When it fails

Follow the [agent operator protocol](../conventions/agent-operator-protocol.md) for any gbrain error `code`, exit code, `[AGENT]` block or notice block. Specific to this skill:

- The source page returns `page_not_found`: resolve the real slug first; never publish a guessed page.
- `gbrain files upload` / `gbrain files signed-url` fails (storage not configured, `bucket_not_found`): tell the user publishing needs storage and run `gbrain doctor --json`; do not paste private page content instead.

## Anti-Patterns

- **Publishing without encryption.** Brain content is private. Default to password-protected unless the user explicitly says "open", "no password", or "public".
- **Sharing password and URL in the same channel.** Always share the password via a different channel than the URL for security.
- **Assuming the user wants raw markdown.** The publish command produces beautiful HTML. Don't copy-paste markdown when `gbrain publish` exists.
- **Including internal metadata.** Never manually share content that contains frontmatter, source citations, or timeline sections. Let the publish command strip it.

## Output Format

```
PUBLISHED: [page title]
========================

File: [output path]
Encrypted: [yes (AES-256-GCM) / no]
Password: [auto-generated password / user-provided / none]
Size: [file size]

Share the file via: [email / Slack / Airdrop / cloud upload]
Share the password via: [a different channel]
```

## Tools Used

- `gbrain publish` -- deterministic HTML generation (no LLM calls)
- `gbrain files upload` -- upload to cloud storage (optional)
- `gbrain files signed-url` -- generate access links (optional)
