# frozen_string_literal: true

# Wall in front of an outlet that only allowlisted emails can pass.
# `allowed_emails` is exact-match (case-insensitive). `allowed_domains`
# is a suffix match against the part after the last `@`. Either match
# admits.
#
# **Verified email is required.** A user who signed up via password
# (RegistrationsController#create) is signed in immediately — their
# `email_verified_at` is nil until they redeem a magic link, click an
# email confirmation, etc. Without a verification check here, an
# attacker could register `eve@allowlisted-domain.com` (an email
# they don't own) and pass the gate via the auto-created session.
# So we require `user.email_verified_at.present?`. Google OAuth and
# magic-link flows both set that timestamp on success, so users
# coming in through those paths are unaffected.
#
# If you need stricter "Google-MFA was used for this session"
# enforcement, that's a separate gate (or predicate enrichment) on
# top — not what this gate provides today.
class Outlets::Gates::EmailAllowlist < Outlets::Gates::Base
  attr_reader :allowed_emails, :allowed_domains

  def initialize(allowed_emails: [], allowed_domains: [])
    @allowed_emails  = Array(allowed_emails).map  { |e| e.to_s.downcase.strip }
    @allowed_domains = Array(allowed_domains).map { |d| d.to_s.downcase.strip }
  end

  def admits?(user:, cookies: nil)
    return false unless user
    # Closes the password-signup-with-someone-else's-email bypass:
    # a User row with a domain-allowlisted email but no proven
    # ownership of that mailbox does NOT pass.
    return false unless user.email_verified_at.present?

    email = user.email_address.to_s.downcase
    return false if email.empty?
    return true if @allowed_emails.include?(email)

    # Defense in depth: require exactly one `@` and a non-empty domain
    # before allowlist match. User#email_address is normally validated
    # upstream, but a malformed row (no `@`, or multiple `@`) shouldn't
    # silently match a domain string in the allowlist.
    parts = email.split("@")
    return false unless parts.length == 2 && parts.none?(&:empty?)
    @allowed_domains.include?(parts.last)
  end
end
