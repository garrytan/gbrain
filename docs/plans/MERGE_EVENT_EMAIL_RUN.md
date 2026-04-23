# Plan: Merge EventEmailRun into GenericEmailRun

**Goal:** Delete `EventEmailRun`, `EventEmailReviewer.tsx`, and the parallel event-specific controllers/services/jobs. All batch event emails flow through `GenericEmailRun` + the ERB review UI under `/admin/generic_email_runs/`.

**Why:** Two near-identical models with two parallel UIs is the source of confusion. PR #922 (this branch) brought them even closer — both writer services now short-circuit for zero-AI-block "static" runs, the AI block is deletable, the audience resolver supports `actblue_contributors` for event-scoped runs, and `EmailBlockable` permits zero AI blocks. The remaining surface deletion is cleanup.

**Resolved decisions:**
- ✅ Preserve all historical email runs — migrate every `event_email_run` row into `generic_email_runs`.
- ✅ AI-per-recipient already works on GenericEmailRun.
- ✅ Fold the `Event*` → unprefixed rename into this PR.
- ✅ Event-typed dropdowns + audience options only appear when the run has an `event_id`.

---

## What PR #922 already shipped (no longer in scope)

These items from the original plan are **done** on this branch:
- ✅ **Static-run support on GenericEmailRun.** Both writer services short-circuit the LLM when no AI block exists. Verified at 26ms / zero tokens.
- ✅ **`EmailBlockable` permits zero AI blocks** (`ai_count > 1` is the error, not `!= 1`).
- ✅ **AI block is deletable** in the builder UI.
- ✅ **`actblue_contributors` audience** in `EmailRunRecipientResolver` targets `EventInvitation.confirmed` (incl. shadow/custom-amount). Includes shadow users (`User.real` deliberately skipped for this audience).
- ✅ **`not_rsvped` audience** in `EmailRunRecipientResolver` — "Members + Non-Members not yet confirmed for this event." Honors `membership_status` filter (member subset supported in resolver, not yet exposed in UI per JS comment).
- ✅ **Sentence-based audience chip builder** in `generic_email_form_controller.js` — replaced the dropdown. Chips: cohort (Member/Non-Member), RSVP (all/not_rsvped/rsvped), Press (toggle). Computes `audience_choice` client-side and maps to 5 resolver values: `all` / `members_only` / `non_members_only` / `not_rsvped` / `actblue_contributors`.
- ✅ **Audience options scoped to event ticketing_mode** — ActBlue-only options hidden on non-ActBlue events.
- ✅ **Auto-confirm paid donors** changes `EventInvitation` lifecycle in ways the audience filters already account for.

This means the **block-builder static pattern is canonical for new runs.** Admins delete the AI block and add text/cta/image/divider blocks.

⚠️ **Two static paths still coexist:** EventEmailWriterService now explicitly preserves the legacy `static_content` path. From the code comment:

> "Must require blocks.any? so we don't accidentally intercept legacy static_content runs (blocks=[]) that have their own static_subject/static_body interpolation path."

So historical EventEmailRun rows with `email_type == "static_content"` still use `static_subject`/`static_body` with `{{first_name}}` per-recipient interpolation, and that path is alive. The data migration (Commit 4) must handle these rows explicitly — they cannot just be dropped or converted lossily. See Commit 4 for the translation strategy.

---

## Remaining gap analysis

1. **Event email types not yet on GenericEmailRun:** `you_should_meet`, `save_the_date`, `waitlist_invite`. (`static_content` is dropped — superseded by deletable AI block.)
2. **Audience enum semantics:** `members_only` / `non_members_only` cohorts of the invite list. `actblue_contributors` exists; the members-of-invite-list combinations don't yet.
3. **Per-type eligibility filters:** `EventEmailGenerationService.eligible_users` knows `you_should_meet` requires a meeting_group, `waitlist_invite` targets waitlisted invitations, etc.
4. **Event show page integration:** `events/show.html.erb` reads `@event.event_email_runs` — must read from `generic_email_runs` filtered by `event_id`.
5. **Per-recipient token interpolation in static blocks** — *out of scope for this consolidation*, see callout above.

---

## Commit-by-commit plan (5 commits)

### Commit 1 — Backend capability: teach GenericEmailRun the event email types
**Goal: make the generic system capable of representing and resolving recipients for `you_should_meet`, `save_the_date`, `waitlist_invite`, and member-filtered invite-list audiences. UI doesn't expose any of this yet — Commit 2 does that.**

- `GenericEmailRun::EMAIL_TYPES` += `you_should_meet`, `save_the_date`, `waitlist_invite`. (No schema migration — `static_subject`/`static_body` not needed; static = delete AI block.)
- `EmailRunRecipientResolver`:
  - **Per-type eligibility:** move `you_should_meet` (requires meeting_group), `waitlist_invite` (waitlisted invitations only), `save_the_date` (whatever the current EventEmail logic does) from `EventEmailGenerationService.eligible_users` here, dispatched on `(email_type, event)`.
  - **Member-filtered invite list:** add `audience_filter.membership_status` of `["member"]` / `["non_member"]` combined with `audience_choice == "event_invite_list"` — matches EventEmailRun's three-way `audience` enum (`all` / `members_only` / `non_members_only`).
- Move event-readiness gating (event has confirmed time/location for invite types) from `EventEmailRunsController#create` into `EmailRunGenerationService` so the controller stays thin.
- Update `docs/schema/engagement_and_email.md`.
- Tests: `email_run_recipient_resolver_test.rb` — assert each new audience combo + each per-type eligibility filter resolves to the same user set as the existing event service does today (port cases from `event_email_generation_service_test.rb`).

### Commit 2 — UI: surface the new email types in the generic builder
**Goal: let an admin actually pick "you_should_meet" / "save_the_date" / "waitlist_invite" with appropriate audience chips. Pure UI commit — Commit 1 already made the backend handle it.**

- Email type picker:
  - When `@run.event_id.present?`, expand the existing email-type picker (currently `initial_invite`/`follow_up`) to include `you_should_meet`, `save_the_date`, `waitlist_invite`. Mirror the ticketing_mode-scoping pattern PR #922 introduced — e.g. `waitlist_invite` only meaningful when the event has a waitlist.
- Audience chip builder (`generic_email_form_controller.js`):
  - The chip mapping table currently produces 5 `audience_choice` values. For `you_should_meet`, `save_the_date`, `waitlist_invite` the audience is *implicitly determined by the email type* (e.g. waitlist_invite → waitlisted invitations, period). Decide: (a) hide the audience chip row entirely for these types and surface a static "Audience: waitlisted invitations" label, or (b) keep chips visible but disable conflicting choices. (a) is cleaner; recommend that.
  - The resolver dispatches on `(email_type, event)` per Commit 1, so the JS doesn't need to compute these audiences — it just needs to suppress chips for type-determined audiences.
- `Admin::GenericEmailRunsController#create` permits the new email_types.
- Browse-verify: create a `you_should_meet` and a `waitlist_invite` run with an event attached and confirm the recipient list matches what the equivalent EventEmailRun produces.

### Commit 3 — Event show page points at generic runs
- `app/models/event.rb`: add `has_many :generic_email_runs, dependent: :nullify`.
- `app/views/admin/events/show.html.erb`: replace `@event.event_email_runs.not_deleted.recent.limit(3)` with `@event.generic_email_runs.not_deleted.recent.limit(3)`.
- `app/presenters/admin/event_show_presenter.rb`: rewrite the user_emails subquery to join `user_emails` to `generic_email_runs` filtered by `event_id`. (PR #922 already touched this presenter — read its current state carefully.)
- "New email" button on event show points at `new_admin_generic_email_run_path(event_id: @event.id)`.

### Commit 4 — Data migration: copy EventEmailRun rows → GenericEmailRun
**Preserve all history. No row deleted.**
- Migration:
  - Add `generic_email_runs.legacy_event_email_run_id` (temporary, for traceability — dropped in Commit 5).
  - For each `event_email_run`: insert a `generic_email_runs` row preserving `created_at`, `updated_at`, `deleted_at`, `status`, `blocks`, count columns, all timestamps, `special_instructions`, `event_id`, `email_type`, `triggered_by`.
  - Translate `audience` enum → `audience_filter` JSONB. The mapping depends on the email_type's implicit base scope (invite-style types have base = invite list; per-type types like `you_should_meet` have their own base):
    - `all` → `{audience_choice: "event_invite_list"}`
    - `members_only` → `{audience_choice: "event_invite_list", membership_status: ["member"]}`
    - `non_members_only` → `{audience_choice: "event_invite_list", membership_status: ["non_member"]}`
    - For `you_should_meet`/`waitlist_invite`/`save_the_date` rows: `audience_filter` can be `{}` (the resolver dispatches on email_type to compute the implicit audience).
  - **For `email_type == "static_content"` rows:** these have `blocks=[]` and use `static_subject`/`static_body` with `{{first_name}}` per-recipient interpolation. Two viable strategies — pick after inspecting prod data:
    1. **Faithful preservation:** add `static_subject`/`static_body` columns to `generic_email_runs`; copy the values; teach `EmailWriterService` (the merged writer in Commit 5) the same interpolation path. Preserves per-recipient personalization for any historical row that gets re-sent or audited.
    2. **Lossy conversion:** `static_subject` → run's `name`; `static_body` → single `text` block; `email_type` → `initial_invite` (or new `static` type if we want to preserve the "no AI" intent at read time). Loses `{{first_name}}` interpolation, but historical rows are already sent so nobody sees the loss.
    - Recommendation: **strategy 1** if there are >0 unsent historical static_content runs OR if admin auditing of past sends matters (and `{{first_name}}` was visibly rendered in those emails). Strategy 2 otherwise.
  - Re-point `user_emails.event_email_run_id` → `user_emails.generic_email_run_id` via the mapping. (Verify `user_emails.generic_email_run_id` column exists; add via migration if missing.)
  - Re-point `user_emails.event_email_run_id` → `user_emails.generic_email_run_id` via the mapping. (Verify `user_emails.generic_email_run_id` column exists; add via migration if missing.)
- Verify counts: `EventEmailRun.count == GenericEmailRun.where.not(legacy_event_email_run_id: nil).count` and `UserEmail` re-point completeness.
- **Inspect prod first** via `bin/gl --prod sql` — confirm what `static_content` rows actually look like (block contents, populated columns, count) before finalizing translation logic.

### Commit 5 — Delete the parallel event stack + drop `Event*` prefixes
After Commit 4 is verified in staging:
- **Delete:** `app/models/event_email_run.rb`, `app/controllers/admin/event_email_runs_controller.rb`, `app/controllers/admin/event_email_run_emails_controller.rb`, `app/views/admin/event_email_runs/`, `app/javascript/react/EventEmailReviewer.tsx`, `app/services/event_email_generation_service.rb`, `app/services/event_email_run_send_service.rb`, `app/jobs/event_email_*.rb`, the event_email_runs routes block, corresponding tests.
- **Rename (drop the `Event` prefix — these now serve all generic runs):**
  - `EventEmailWriterService` → `EmailWriterService` (and merge `GenericEmailWriterService` into it). The block-builder static short-circuit is identical in both. **If Commit 4 chose strategy 1** (faithful static_content preservation), the merged writer must also keep the legacy `static_content` path (interpolate `{{first_name}}` from `static_subject`/`static_body` when `blocks=[]` and `static_body` present). **If strategy 2**, that path can be deleted entirely since no GenericEmailRun row will ever hit it.
  - `EventEmailContextBuilder` → `EmailContextBuilder` (branches on `run.event.present?`).
  - `EventEmailPromptBuilder` → `EmailPromptBuilder`.
  - `EventEmailMailJob` → fold into `GenericEmailMailJob` (or rename the consolidated job to `EmailMailJob`).
  - `EventMailer.ai_event_email` → fold into `GenericEmailMailer` (or rename to `EmailMailer.ai_email` + rename view templates).
  - **Keep the `:event_email` channel symbol** in the LLM cost ledger stable — renaming it loses historical cost attribution. Document in code that the symbol is legacy-stable.
- Update `app/presenters/admin/unified_run_presenter.rb` — drop the EventEmailRun branch.
- Update `lib/tasks/emails.rake` (3 references — port to GenericEmailRun).
- Update `test/mailers/previews/event_mailer_preview.rb`.
- **Leave `event_email_runs` table in place** — dropping it is tracked as a P2 TODO under Email System in `TODOS.md`, to be done in a follow-up PR after this consolidation has run cleanly in production for a release cycle. Dual-deploy safety: if a bug surfaces post-deploy, we can revert without losing access to the source data.

---

## Risk callouts

- **Eval risk:** writer services merged in Commit 5. Both already have identical static-run short-circuits, but the LLM path moves around. Eval suite must pass before merge per `docs/EVALS.md`.
- **`structure.sql` (Commit 4):** read every diff per the safety rail. PR #922 has migrations; this PR will too — coordinate carefully with main.
- **Event show page (Commit 3):** PR #922 already changed `event_show_presenter.rb` substantially (unified Needs Review). Re-read its current shape before re-rewriting the user_emails subquery. Browse-verify the event show page after.
- **Static content row migration (Commit 4):** inspect prod via `bin/gl --prod sql` before writing translation logic — confirm row count, `blocks` contents, and whether `static_subject`/`static_body` are always populated.
- **`:event_email` LLM ledger symbol (Commit 5):** keep stable to preserve historical cost attribution.
- **No destructive `rails runner`** — all data movement goes through Commit 4 with test coverage.
