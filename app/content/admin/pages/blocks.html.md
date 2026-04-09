---
title: Blocks
layout: docs
section: System
section_order: 3
---

# Blocks

Blocks keep bad actors off the site. There are three kinds: **IP blocks**, **Device blocks**, and **Name & Email blocks** (called "identity blocks" in the code).

All three live on a single page at **Admin → Blocks**.

## What each kind does

### IP blocks

Block traffic from a specific IP address or subnet (CIDR range). Use for spam, brute-force login attempts, or known-bad traffic sources.

### Device blocks

Block a specific device fingerprint (a UUID the browser hands over). Use when a user is dodging a ban by signing up with a fresh email or new IP — the device fingerprint travels with the browser.

### Name & Email blocks

Block by name string or by email address. Use for known bad actors trying to re-create accounts under different identities.

## The dashboard

Open `/admin/blocks`. The page is one long scroll with three sections stacked vertically:

1. **Name & Email Blocks**
2. **IP Blocks** (with allowlist and blocklist sub-sections)
3. **Device Blocks** (with allowlist and blocklist sub-sections)

Each section has its own table and its own create form at the top. Pagination is per-section (50 per page).

## What you can see in each row

### IP and Device blocks

- **Address / Device ID** — The thing being blocked.
- **Location** (IP only) — City, country, geolocation.
- **Reason** — Free-text or one of the suggested reasons.
- **Added by** — Which admin created the block.
- **Created** — How long ago.
- **Expires** — Date/time, or "Permanent" if no expiry was set, or an "Expired" badge if the expiry has passed.
- **Hits (24h)** — How many requests have hit this block in the last 24 hours. Red badge if non-zero.
- **Affected users** — Up to 3 users currently associated with this IP or device, with a "blocked" badge if they're already blocked. "+N more" if there are more.
- **Delete** button.

### Name & Email blocks

- **Type** — Name or Email badge.
- **Value** — The string being blocked.
- **Reason**, **Added by**, **Created**.
- **Delete** button.

(Name & Email blocks have no expiry, no hit counter, no affected-users column.)

## Creating a block manually

Each section has a form at the top.

### IP block form

- **Type** — Block or Allow (allowlist takes precedence over blocklist).
- **IP / CIDR** — A single address (`1.2.3.4`) or a range (`1.2.3.0/24`).
- **Reason** — Dropdown of common reasons (Spam, Bot, Abuse, VPN Range, Tor Exit Node, Data Center, Other).
- **Expires** — Optional. Leave blank for a permanent block.

### Device block form

- **Type** — Block or Allow.
- **Device ID** — The UUID. Get it from the user's Devices tab on their profile.
- **Reason** — Dropdown (Spam, Bot, Abuse, VPN Hopper, Multi-account, Other).
- **Expires** — Optional.

### Name & Email block form

- **Type** — Name or Email.
- **Value** — The string to block.
- **Reason** — Free-text only. No dropdown.

## Cascade blocking from a user page

You usually don't create blocks one at a time. The fastest way to block someone is from their [user page](/admin/docs/users):

1. Open the user.
2. Click **Block**.
3. Confirm.

This runs the **block cascade**:

- The user's account is marked blocked, signed out everywhere, and their membership is paused.
- Every device fingerprint they've ever used gets a **Device block**.
- Their registration IP and last sign-in IP get **IP blocks**.

You'll see a result message like *"Jane Doe has been blocked. 4 device(s) blocked. 2 IP(s) blocked."*

Cascade-created blocks are tagged internally with the user that triggered them. On unblock, the cascade is reversed — but if another blocked user shares the same IP or device, the block stays attached to *that* user instead of being deleted.

## Removing a block

Click **Delete** (or **Remove** for allowlist entries) on any row. You'll get a Turbo confirmation dialog. The block is permanently deleted — there's no soft-delete or trash.

## How expiry actually works

Setting an expiry on an IP or device block does **not** schedule an automatic unblock job. The expiry is checked at request time: if a request comes from a blocked IP and the block has expired, the request is allowed through. The expired row stays in the database — it's just no longer enforced.

So expired blocks pile up in the table. You can clean them out manually by deleting them, but it's not required.

## Things that don't exist (yet)

- **No tabs or filtering** on the blocks dashboard. The three sections are stacked. Pagination is per-section.
- **No edit / update** for an existing block. Delete it and create a new one.
- **No expiry on Name & Email blocks.** They are permanent.
- **No reason dropdown for Name & Email blocks.** Free text only.
- **No automatic unblock job.** Expired blocks stay in the table; they're just no longer enforced.
- **No soft delete.** Delete is permanent.
