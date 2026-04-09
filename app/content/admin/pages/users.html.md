---
title: Users
layout: docs
section: Community
section_order: 1
---

# Users

Everyone on Garry's List is a User — members, applicants, admins, and people who signed up but never finished. The Users section is where you find people, look at their history, and take action on accounts.

## Finding people

Open **Admin → Users**. The index has a search bar at the top, status filter tabs, and a paginated table.

### Search

The search bar is live: type at least 2 characters and you get up to 8 matches by name or email. Click any result to jump to that user.

### Status tabs

The tabs at the top filter by membership and role:

- **All** — every user
- **Active** — paying members
- **Approved** — approved but not yet paid
- **Applied** — application submitted, waiting for review
- **No App** — signed up but never started an application
- **Blocked** — currently blocked from the site
- **Admins** — admin accounts
- **Lifetime** — lifetime members
- **Elected** — flagged as elected officials
- **Press** — flagged as press / media

### Location filters

You can also filter by city, county, state, country, or SF supervisor district. These show up as removable badges next to the search bar — click the × to drop one, or "Clear all".

### Filtering by IP

If you suspect abuse from a specific address, you can filter the list to "everyone who registered or signed in from this IP." The IP filter shows the address, its geolocation, and how many users share it. There's also a quick **Block this IP** / **Block Subnet** button right there.

### Export

Click **Export CSV** to download the currently filtered list. The file has 35 columns (membership status, social connections, screening data, etc.) and is named `Garry's List Users - {filter} - {date}.csv`.

## The user page

Click any user in the list to open their profile. The header at the top has action buttons; the body has an Overview tab with all the details, plus more tabs for activity, comments, emails, and so on.

### Action buttons (top of page)

| Button | What it does |
|---|---|
| **Edit** | Open the edit form (name, admin flag, password reset, comment-approval requirement, elected/press details). |
| **Impersonate** | Log in as this user. See [Impersonation](#impersonation) below. |
| **Block** / **Unblock** | Block the user. See [Blocking](#blocking) below. |
| **Require / Remove Comment Approval** | Force their comments through admin moderation. |
| **Merge into another user...** | Combine duplicate accounts. See [Merging](#merging) below. |
| **Delete account...** | Soft-delete the account through an audited deletion flow. |

> **The block/unblock buttons are hidden for admin users.** You cannot block another admin from the user page. Remove their admin flag first.

### Overview tab

The default tab. Sections include:

- **User Information** — Name, email, membership status, role, OAuth provider, email verification, TOS acceptance, join date, user ID.
- **Linked Emails** — All email addresses tied to this account. You can add a new linked email (auto-verified) or remove existing ones.
- **Elected Official banner** (blue, if applicable) — Office and jurisdiction.
- **Press / Media banner** (yellow, if applicable) — Outlet and role.
- **Location & Districts** — Address, city/state, geocoded coordinates, OCD IDs, SF supervisor district. Expandable history of past locations.
- **Political Profile** — If the user filled it in: completeness score, origin story, motivation, issue positions, admired/disliked politicians.
- **Registration IP & Last Sign-in IP** — Both addresses, their geolocation, the count of other users on each, and quick block buttons.
- **Sign-in stats** — Sign-in count, last sign-in, referral article, external referrer.
- **Signup metadata** (expandable) — Source, referrer, UTM params, user agent.

### Right sidebar

- **User Notes widget** — Add private notes about the user with an optional 1–5 star rating. Garry's ratings are weighted 3× when computing the user's average rating.
- **Memories** — AI-extracted facts about the user from past conversations and emails.
- **Recent Comments** — Quick view of their last comments.

### Other tabs

- **Activity** — Article reading history with timestamps and duration.
- **Comments** — Paginated list of every comment they've left.
- **Emails** — Their digest email conversations and replies. You can mark replies read/unread.
- **Application** — Membership application details (only if they have a membership).
- **Audit Log** — Actions taken on this user (who blocked them, who approved them) and actions taken by them (if they're an admin).
- **Login History** — Paginated login events.
- **Devices** — Device fingerprints they've used.

### AI summary

Above the tabs there's an AI-generated narrative summary of the user (drawn from their conversations, memories, political profile, email behavior, and reading patterns). It loads lazily — click to expand if it isn't showing yet.

## Blocking

Use **Block** when someone is spamming, abusing the site, or otherwise needs to be cut off.

1. Click **Block** in the header. Confirm the dialog ("They will be immediately logged out, unable to log back in, and will receive no further emails.")
2. The user is signed out everywhere, their membership is paused, and the system also blocks every device and IP they've used.

You'll see a result message like *"Jane Doe has been blocked. 3 device(s) blocked. 2 IP(s) blocked."*

To reverse: click **Unblock**. Their membership status is restored, and the cascade blocks are removed (unless other blocked users share the same device or IP — in that case the blocks stay attached to those other users).

For more on how blocks work across IPs, devices, and identities, see [Blocks](/admin/docs/blocks).

## Impersonation

When you need to see exactly what a user sees — to debug a complaint, verify a permission, or check that something rendered correctly — use **Impersonate**.

1. Click **Impersonate** on the user's page. Confirm the dialog.
2. You'll be redirected to the public site, logged in as that user. A banner appears at the top of every page so you know.
3. Click **Stop Impersonating** in the banner to return to your own session.

Every impersonation start and stop is logged in the audit log.

## Merging duplicate accounts

If a user has two accounts (one made with email, another with Google, and they didn't realize), you can merge them.

1. On the **kept** account, click **Merge into another user...** in the header. (Confusingly, the "kept" account is the source — it's the one you're merging *from*.)
2. On the merge page, search for the target user (the account that will absorb the data).
3. The preview shows what will transfer (comments, memories, notes, etc.) and where there are conflicts.
4. If both accounts have a membership, choose which one to keep with the radio buttons.
5. Click **Merge** to execute. The action is **irreversible** — all records transfer to the target, and the source account is locked.

You'll be redirected to the target user's page with a success message.

> Merge is **disabled** for admin accounts and accounts that have already been merged.

## Linked emails

A user can have multiple email addresses tied to one account — one primary (used for login and notifications) and any number of additional ones.

To manage:

1. Open the user.
2. On the Overview tab, scroll to the **Linked Emails** section.
3. Use **Add (auto-verified)** to add an email — admin-added emails skip the verification step.
4. Click the remove link next to any email to drop it.

## Things that don't exist (yet)

- **No "Notes" tab.** Notes live in the right sidebar widget, not as a separate tab.
- **No inline editing on the show page.** Edits go through the dedicated edit form (click **Edit**).
- **No delete button on the show page.** Deletion goes through a separate audited flow accessed via "Delete account...".
