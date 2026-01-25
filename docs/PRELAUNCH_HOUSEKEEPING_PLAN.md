# Pre-Launch Housekeeping

Everything needed to ship Garry's List to real users on Heroku.

## 1. Account & Settings

### Account Page (`/account`)
Central hub for user settings. Clean, simple layout.

**Profile Section**
- [ ] Profile image upload (ActiveStorage → S3)
- [ ] Display name (editable)
- [ ] Email (display only, or editable with re-verification?)

**Social Links Section**
- [ ] X (Twitter) handle
- [ ] Threads handle
- [ ] Instagram handle
- [ ] (No Bluesky)

**Privacy Section**
- [ ] Public profile toggle ("Show my profile on the site")
  - If off: cannot leave comments (no anonymous commenting allowed)

**Email Preferences Section**
- [ ] Email frequency: Off / Daily / Weekly
- [ ] (Future: granular controls per notification type)

**Security Section**
- [ ] Change password
- [ ] (Future: connected accounts, 2FA)

**Danger Zone**
- [ ] Delete account (soft delete, 30-day grace period?)
- [ ] Download my data (nice to have, not required for launch)

### Database Changes

```ruby
# add to users table
add_column :users, :avatar, :string  # or use ActiveStorage
add_column :users, :display_name, :string
add_column :users, :x_handle, :string
add_column :users, :threads_handle, :string
add_column :users, :instagram_handle, :string
add_column :users, :public_profile, :boolean, default: true
add_column :users, :email_frequency, :string, default: 'weekly'  # off/daily/weekly
add_column :users, :deleted_at, :datetime  # soft delete
```

### Routes

```ruby
resource :account, only: [:show, :update] do
  member do
    patch :update_password
    delete :destroy  # soft delete
  end
end
```

## 2. Pre-Launch Gate

### How It Works

1. Unauthenticated visitors to `/` see minimal homepage (logo only)
2. Homepage has "I have an invite" button
3. Clicking opens modal/form for invite code
4. Valid code sets `invited=true` cookie (long expiry, 1 year)
5. Cookie holders see the real homepage
6. Logged-in users always see real homepage

### Implementation

**InviteGate Concern**
```ruby
# app/controllers/concerns/invite_gate.rb
module InviteGate
  extend ActiveSupport::Concern

  private

  def require_invite_or_login
    return if user_signed_in?
    return if cookies[:invited] == 'true'
    return unless Rails.application.config.prelaunch_mode

    render 'pages/prelaunch', layout: 'minimal'
  end

  def grant_invite_access(code)
    if valid_invite_code?(code)
      cookies[:invited] = { value: 'true', expires: 1.year.from_now }
      true
    else
      false
    end
  end

  def valid_invite_code?(code)
    # Simple: single code from environment
    # Or: database of codes with usage limits
    code.downcase.strip == ENV['INVITE_CODE']&.downcase
  end
end
```

**Prelaunch Homepage**
```erb
<!-- app/views/pages/prelaunch.html.erb -->
<div class="min-h-screen flex flex-col items-center justify-center bg-white">
  <%= image_tag "logo.png", class: "w-48 mb-8" %>

  <button onclick="showInviteModal()" class="text-gray-500 hover:text-gray-700 text-sm">
    I have an invite
  </button>

  <!-- Modal with code input -->
</div>
```

**Configuration**
```ruby
# config/environments/production.rb
config.prelaunch_mode = ENV['PRELAUNCH_MODE'] == 'true'
```

### Invite Code Strategy

**Decision: Single shared code** ✅
- Set `INVITE_CODE=xxx` in env
- Share with early users
- Simple, good enough for soft launch

(Future: If tracking is needed, add InviteCode model with `code`, `uses`, `max_uses`, `expires_at`)

## 3. Launch Hygiene

### Email Delivery

**Provider: Resend** (YC W23)
- [ ] Create Resend account
- [ ] Add DNS records (SPF, DKIM)
- [ ] Configure Action Mailer for production

```ruby
# Gemfile
gem 'resend'

# config/environments/production.rb
config.action_mailer.delivery_method = :resend
config.action_mailer.resend_settings = {
  api_key: Rails.application.credentials.dig(:resend, :api_key)
}
```

**Emails Needed**
- [ ] Password reset (already exists from Rails auth)
- [ ] Email verification (required before commenting/members-only access)
- [ ] Welcome email (optional)
- [ ] Daily/weekly digest (newest un-emailed Posts, based on email_frequency)

### Legal Pages

- [ ] `/terms` - Terms of Service
- [ ] `/privacy` - Privacy Policy (provided by Garry - attach to site)
- [ ] Footer links to both

**Required Footer Text:**
```
Paid for by Garry's List, a 501(c)(4) non-profit organization.
```

**Contact Email:**
- [ ] Set up `info@garryslist.org` as catch-all (Garry + Forrest monitor)
- Required for privacy policy contact info

**Mailing Address (for legal docs):**
```
560 20th St
San Francisco, CA 94107
```

**Legal Doc Placeholders to Replace:**
- `[contact email]` / `[Insert Contact Email]` → `info@garryslist.org`
- `[Insert Address]` → `560 20th St, San Francisco, CA 94107`

### Error Pages

- [ ] `public/404.html` - styled "Page not found"
- [ ] `public/500.html` - styled "Something went wrong"
- [ ] Use the bear logo, keep it simple and friendly

### Favicon

- [ ] Generate favicon set from bear logo
- [ ] `/favicon.ico` (16x16, 32x32)
- [ ] Apple touch icon (180x180)
- [ ] `site.webmanifest` for PWA basics

```bash
# Generate with ImageMagick
magick logo.png -resize 32x32 public/favicon.ico
magick logo.png -resize 180x180 public/apple-touch-icon.png
```

### Health Check

```ruby
# config/routes.rb
get '/health', to: proc { [200, {}, ['ok']] }
```

Heroku and monitoring services hit this to verify the app is running.

### Analytics

**PostHog** for product analytics:
- [ ] Create PostHog account
- [ ] Add PostHog JS snippet to application layout
- [ ] Configure key events (signup, verification, chat usage)

```ruby
# Add to credentials
posthog:
  api_key: xxx
```

## 4. Infrastructure & Security

### Rate Limiting

**Rack::Attack** for request-level throttling:

```ruby
# config/initializers/rack_attack.rb
class Rack::Attack
  # Limit chat API (expensive)
  throttle('chat/ip', limit: 20, period: 1.minute) do |req|
    req.ip if req.path == '/chat/messages' && req.post?
  end

  # Limit signups
  throttle('signups/ip', limit: 5, period: 1.hour) do |req|
    req.ip if req.path == '/users' && req.post?
  end

  # Limit login attempts
  throttle('logins/ip', limit: 10, period: 1.minute) do |req|
    req.ip if req.path == '/session' && req.post?
  end
end
```

### Spam Protection

**Option A: Honeypot field** (simple, no JS required)
- Add hidden field to signup form
- Bots fill it, humans don't
- Reject submissions with filled honeypot

**Option B: Turnstile** (Cloudflare's reCAPTCHA alternative)
- Free, privacy-friendly
- Add to signup and password reset forms

Recommendation: Start with honeypot, add Turnstile if spam becomes an issue.

### Production Credentials

Verify these are in `rails credentials:edit --environment production`:

```yaml
# Required
secret_key_base: xxx
database_url: (or via Heroku config)

# Services
openai:
  api_key: xxx
anthropic:
  api_key: xxx
firecrawl:
  api_key: xxx
x_api:
  bearer_token: xxx

# Email
resend:
  api_key: xxx

# Analytics
posthog:
  api_key: xxx

# OAuth
google:
  client_id: xxx
  client_secret: xxx

# Storage
aws:
  access_key_id: xxx
  secret_access_key: xxx
  bucket: xxx
  region: xxx
```

### Heroku Setup

```bash
# Create app
heroku create garryslist

# Add Postgres
heroku addons:create heroku-postgresql:essential-0

# Add Redis (for Sidekiq/caching)
heroku addons:create heroku-redis:mini

# Set config vars
heroku config:set RAILS_ENV=production
heroku config:set RAILS_MASTER_KEY=$(cat config/credentials/production.key)
heroku config:set PRELAUNCH_MODE=true
heroku config:set INVITE_CODE=your-secret-code

# Deploy
git push heroku main

# Run migrations
heroku run rails db:migrate

# Seed data (if needed)
heroku run rails runner "load 'db/seeds/garrytan_tweets.rb'"
```

## 5. Nice to Have (Post-Launch)

These can wait but should be on the radar:

- [ ] **Sentry** - error tracking and alerting
- [ ] **Papertrail** - log aggregation
- [ ] **New Relic / Scout** - APM for performance
- [ ] **Automated backups verification** - test restore process
- [ ] **SEO meta tags** - og:image, description per page
- [ ] **Download my data** - GDPR/CCPA compliance
- [ ] **Admin audit log** - track admin actions

## Implementation Order

Suggested sequence:

### Week 1: Account Foundation
1. Database migration for user fields
2. Account settings page (profile, social, password)
3. Profile image upload
4. Delete account (soft delete)

### Week 2: Pre-Launch Gate
5. Prelaunch homepage
6. Invite code system
7. Cookie-based access

### Week 3: Polish
8. Email delivery setup (Resend)
9. Email verification flow
10. Legal pages (Terms, Privacy)
11. Error pages, favicon
12. Rate limiting
13. Health check endpoint

### Week 4: Deploy
14. Heroku setup
15. Production credentials
16. DNS / domain setup
17. Test everything
18. Soft launch with invite codes

## Decisions (Resolved)

1. **Email verification?** ✅ Yes, require email verification before commenting/members-only access

2. **Invite code tracking?** ✅ Single shared code via ENV var for now - simple approach

3. **Soft delete policy?** ✅ Soft delete only, never hard delete. All user data (users, comments, memories, profiles, etc.) uses `deleted_at` column. All queries must respect soft delete - add tests to verify.

4. **Email digest content?** ✅ Newest Posts that haven't been emailed yet to that user. Track `last_digest_sent_at` on user and `emailed_at` or similar on posts/user join.

5. **Email provider?** ✅ Resend (YC W23) instead of Postmark

6. **Profile visibility scope?** ✅ If hidden, user cannot leave comments. No anonymous commenting.

## Open Questions

(None currently)
