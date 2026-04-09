---
status: next
branch: bradgessler/newsroom/phase-a
depends_on: bradgessler/newsroom
---

# Phase A: Get People in the Door

**Goal:** Admin invites people → they accept → they can manually write posts in /newsroom.
**Effort:** ~1.5 hours CC. 1 migration.

## What ships

### A1. Memberships + Invitations
Port memberships from `newsroom-memberships-ui` branch into `Desk::` namespace. Add invitation link flow.

- `Desk::MembershipsController` — CRUD for newsroom members
- `Desk::InvitationsController` — admin generates invite link with pre-set role
- `InvitationAcceptanceController` (public) — click link → sign in/register → accept/decline
- `NewsroomInvitation` model — token, newsroom_id, role, invited_by_id, expires_at, accepted_at
- Migration: `create_newsroom_invitations` table

**Invitation flow:** Admin generates link (role pre-set) → sends however (email/Slack/text) → person clicks → sign in or register → "You've been invited to join [Newsroom] as [Role]" → accept or decline → they're in.

### A2. Dashboard (simple)
`Desk::DashboardController` at `/newsroom` (root). Newsroom-scoped nav counts + quick actions (new post).

### A3. Sidebar + editor redirect
- Editors see `/newsroom` links in admin sidebar
- Editors landing on `/admin` get redirected to `/newsroom`
- System admins see both panels

### A4. Bookmark Folders
Move `Admin::BookmarkFoldersController` (27 LOC) to `Desk::BookmarkFoldersController`.

## Result

After Phase A ships: an admin can generate an invite link, a person can accept it, log in, and manually create/edit/approve posts at `/newsroom`. The full editorial post workflow from PR #635 is available.

## NOT in scope for Phase A

- X/Twitter integration (Phase C)
- Stories and channels (Phase B)
- Onboarding wizard (Phase C)
- Turbo-native post editor (deferred)
