# frozen_string_literal: true

require "test_helper"

class Outlets::Gates::EmailAllowlistTest < ActiveSupport::TestCase
  # All "positive" stubs include email_verified_at — the gate now
  # requires verified email so a password-only signup with a fake
  # @allowed-domain.com address can't bypass.
  def verified(email)
    stub(email_address: email, email_verified_at: Time.current)
  end

  test "exact email allowlist matches case-insensitively" do
    gate = Outlets::Gates::EmailAllowlist.new(allowed_emails: ["Brad@Garryslist.org"])
    assert gate.admits?(user: verified("BRAD@garryslist.ORG"), cookies: {})
  end

  test "domain allowlist matches the @-suffix" do
    gate = Outlets::Gates::EmailAllowlist.new(allowed_domains: ["garryslist.org"])
    assert gate.admits?(user: verified("anyone@garryslist.org"), cookies: {})
  end

  test "rejects users whose email and domain miss both allowlists" do
    gate = Outlets::Gates::EmailAllowlist.new(
      allowed_emails: ["specific@elsewhere.com"],
      allowed_domains: ["garryslist.org"]
    )
    refute gate.admits?(user: verified("stranger@example.com"), cookies: {})
  end

  test "rejects anonymous visitors" do
    gate = Outlets::Gates::EmailAllowlist.new(allowed_domains: ["garryslist.org"])
    refute gate.admits?(user: nil, cookies: {})
  end

  test "rejects users with blank email even if domain happens to match" do
    gate = Outlets::Gates::EmailAllowlist.new(allowed_domains: [""])
    refute gate.admits?(user: verified(""), cookies: {})
  end

  test "rejects users whose email isn't verified, even if domain matches" do
    # Closes the password-signup-with-someone-else's-email bypass:
    # RegistrationsController#create signs users in immediately and
    # leaves email_verified_at nil. Without this guard, an attacker
    # could register `eve@garryslist.org` and pass the gate as if
    # they owned that mailbox.
    gate = Outlets::Gates::EmailAllowlist.new(allowed_domains: ["garryslist.org"])
    unverified = stub(email_address: "eve@garryslist.org", email_verified_at: nil)
    refute gate.admits?(user: unverified, cookies: {})
  end

  test "normalizes allowlist entries to lowercase + stripped" do
    gate = Outlets::Gates::EmailAllowlist.new(
      allowed_emails: ["  Foo@Bar.COM  "],
      allowed_domains: ["  GARRYSLIST.org  "]
    )
    assert_equal ["foo@bar.com"], gate.allowed_emails
    assert_equal ["garryslist.org"], gate.allowed_domains
  end

  test "rejects malformed email with no @ even if it matches a domain string" do
    # Defense in depth: User#email_address is validated upstream, but a
    # row written via update_column or fixtures could lack a `@`. A
    # bare hostname like "garryslist.org" must NOT match the
    # "garryslist.org" allowed_domain entry.
    gate = Outlets::Gates::EmailAllowlist.new(allowed_domains: ["garryslist.org"])
    refute gate.admits?(user: verified("garryslist.org"), cookies: {})
  end

  test "rejects malformed email with multiple @ to avoid domain confusion" do
    # `"foo@bar@garryslist.org"` would be ambiguous — naive split on
    # first `@` produces "bar@garryslist.org" (mismatch); naive split
    # on last `@` produces "garryslist.org" (false positive). Reject.
    gate = Outlets::Gates::EmailAllowlist.new(allowed_domains: ["garryslist.org"])
    refute gate.admits?(user: verified("foo@bar@garryslist.org"), cookies: {})
  end

  test "is auth-method-agnostic — magic-link and Google users both pass if email matches" do
    # The gate doesn't read user.provider — it only cares about the email
    # (and email_verified_at). This is intentional; document it via a test
    # so a future "tighten this to Google only" change is a deliberate one.
    gate = Outlets::Gates::EmailAllowlist.new(allowed_domains: ["garryslist.org"])
    assert gate.admits?(user: verified("g@garryslist.org"), cookies: {})
    assert gate.admits?(user: verified("m@garryslist.org"), cookies: {})
  end

  test "agent_bypassable? is false — allowlist gates are real perimeters" do
    # If a future outlet allowlists access by `@yc-internal.com`, the
    # agent door must not let an anonymous browser past. Default-deny
    # on Gates::Base + no opt-in here keeps the wall real.
    refute Outlets::Gates::EmailAllowlist.new(allowed_domains: ["x.com"]).agent_bypassable?
  end
end
