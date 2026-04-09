---
title: Feature Flags
layout: docs
section: System
section_order: 2
---

# Feature Flags

Feature flags are global on/off switches for parts of the site. They let us turn a feature on or off without deploying new code.

## Where to find them

Open **Admin → Feature Flags**. The page is a simple table:

| Column | What it shows |
|---|---|
| **Flag** | The flag's key (e.g. `require_payment`). |
| **Description** | A short note about what the flag controls. |
| **Status** | Green "Enabled" badge or gray "Disabled" badge. |
| (no header) | A toggle button: **Enable** or **Disable**. |

## Toggling a flag

1. Find the flag in the list.
2. Click **Enable** or **Disable**. You'll get a confirmation dialog.
3. The change takes effect immediately for all users.

The button label shows the *next* action — if a flag is currently disabled, the button says **Enable**. After you click, the button text flips.

## Creating new flags

> **You cannot create new flags from the admin UI.** Adding a new flag requires a database migration. Ask an engineer to add one.

This is intentional. Code that depends on a flag would break in production if the flag row didn't exist. By forcing flag creation through migrations, we guarantee every flag a feature needs is present in every environment.

## Flags currently in code

| Key | What it controls |
|---|---|
| `real_name_gate` | Require real-name validation during signup. |
| `conversational_onboarding` | Use the lightweight v2 signup flow (social-only, no essays). |
| `require_payment` | Require Stripe payment after approval before granting member features. |
| `show_political_ai` | Show the "Your Political AI" link in the navbar; enables the chat feature. |
| `show_action_groups` | Show Action Groups in the navbar (members and admins only). |
| `election_data` | Show the Elections link in the navbar; enables election features. |
| `digest_action_group_cta` | Include action group CTAs in weekly digest emails. *Defaults to enabled.* |
| `writer_chat_mode` | Enable Writer Chat in the post editor. |
| `email_images` | Allow `<img>` tags in HTML emails. *Defaults to enabled.* |
| `email_link_shortening` | Shorten garryslist.org links to gli.st in emails. *Defaults to enabled.* |
| `auto_video_gen` | Trigger automatic video generation for Garry Tan's X posts. |

The flags marked **Defaults to enabled** are treated as "on" by code that checks them, even if the database row is missing. All other flags default to off.

## Things that don't exist (yet)

- **No "New Feature Flag" form.** New flags come from migrations.
- **No description editor.** The description is set in the migration that creates the flag.
- **No per-user, per-role, or percent-rollout flags.** Flags are global on/off only.
- **No A/B testing or experiment infrastructure.**
- **No audit history.** Only the `updated_at` timestamp is tracked.
