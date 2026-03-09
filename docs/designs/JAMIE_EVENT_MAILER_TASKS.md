# Jamie: EventMailer URL Shortening Tasks

**Context:** We've built a click tracking bridge that creates `EmailEvent` records from `gli.st` short URL clicks (via `RecordLinkClickJob`). This gives us per-user, per-email click attribution. But EventMailer templates don't use `gli.st` shortening yet — so event emails have no click tracking.

**Goal:** Add `gli.st` URL shortening to all EventMailer templates so event email clicks are tracked in the engagement dashboard at `/admin/email_stats`.

## What Needs to Change

### 1. AI Event Email templates (quick fix)

**Files:**
- `app/views/event_mailer/ai_event_email.html.erb`
- `app/views/event_mailer/ai_ysm_email.html.erb`

**Current:** `body_to_html(@body, magic_link_urls: @magic_link_urls)`

**Change to:** `body_to_html(@body, magic_link_urls: @magic_link_urls, shorten_links: true, link_user: @user_email.user, link_context: { user_email_id: @user_email.id })`

**Pattern to follow:** See `app/views/digest_mailer/digest.html.erb` or `app/views/user_mailer/welcome.html.erb` — they already do this.

### 2. Drip templates (needs HTML post-processing)

**Files:**
- `app/views/event_mailer/drip_1.html.erb`
- `app/views/event_mailer/drip_2.html.erb`
- `app/views/event_mailer/drip_3.html.erb`
- `app/views/event_mailer/confirmation.html.erb`

These are standard ERB templates with hardcoded `<a href="...">` links — they don't go through `body_to_html`. Options:

**A) Use `shorten_email_urls` helper directly** — After rendering the template body, pass the HTML through `shorten_email_urls(html, user:, user_email_id:)` in the mailer action. This is the simplest approach.

**B) Convert links to use `body_to_html`** — More invasive, probably not worth it for static templates.

Recommend option A. In `event_mailer.rb`, for each drip action:
```ruby
def drip_1(user_email)
  @user_email = user_email
  # ... existing setup ...
  mail(to: ...) do |format|
    format.html { render layout: "mailer" }
  end
end
```

You'd need to post-process the rendered HTML. Look at how `shorten_email_urls` works in `app/helpers/user_email_helper.rb` (lines 286-312) — it takes HTML, finds `href` attributes pointing at garryslist.org, and replaces them with `gli.st` short URLs with attribution tokens.

## How the Click Tracking System Works

```
  Email sent with gli.st URLs → User clicks → gli.st redirect →
    ├─ LinkClick.create! (raw click data)
    └─ EmailEvent.create!(type: "clicked") (analytics)
         ├─ resend_email_id ← UserEmail.sent_message_id
         ├─ mailer_class ← UserEmail#derived_mailer_class
         └─ clicked_url ← ShortLink.original_url
```

**Key files:**
- `app/helpers/user_email_helper.rb` — `shorten_email_urls` (lines 286-312)
- `app/controllers/short_links_controller.rb` — `gli.st` redirect handler
- `app/jobs/record_link_click_job.rb` — creates LinkClick + bridges to EmailEvent
- `app/models/user_email.rb` — `MAILER_CLASS_MAP` maps email_type → mailer tag

## Testing

After making changes, verify:
1. Send a test event email (any type)
2. Check that links in the email are `gli.st` URLs with `?c=` attribution tokens
3. Click a link — verify `LinkClick` and `EmailEvent` records are created
4. Check `/admin/email_stats` — EventMailer types should appear in the breakdown

Run: `bin/test-lane test/mailers/event_mailer_test.rb` (update existing tests if needed)
