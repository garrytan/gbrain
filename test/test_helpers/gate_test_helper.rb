# frozen_string_literal: true

# Block helpers for stubbing an outlet's gate during a test.
#
# Default outlet is Outlets::GarrysList — pass another outlet for
# explicit RA / multi-outlet scenarios.
#
#   with_gate(code: "test") { get root_path }                          # SharedPassword gate
#   with_gate(Outlets::RootAccess, code: "yc") { ... }
#   with_admin_gate { ... }                                            # Gates::AdminOnly
#   with_email_allowlist_gate(allowed_domains: ["x.com"]) { ... }      # Gates::EmailAllowlist
#   without_gate { ... }                                               # explicit "no gate"
module GateTestHelper
  def with_gate(outlet = Outlets::GarrysList, code: "test", **opts)
    outlet.stubs(:gate).returns(Outlets::Gates::SharedPassword.new(code: code, **opts))
    yield
  ensure
    outlet.unstub(:gate)
  end

  def with_admin_gate(outlet = Outlets::GarrysList)
    outlet.stubs(:gate).returns(Outlets::Gates::AdminOnly.new)
    yield
  ensure
    outlet.unstub(:gate)
  end

  def with_email_allowlist_gate(outlet = Outlets::GarrysList, **opts)
    outlet.stubs(:gate).returns(Outlets::Gates::EmailAllowlist.new(**opts))
    yield
  ensure
    outlet.unstub(:gate)
  end

  def without_gate(outlet = Outlets::GarrysList)
    outlet.stubs(:gate).returns(nil)
    yield
  ensure
    outlet.unstub(:gate)
  end

  # Plant a signed Gated::COOKIE on the test integration session so the
  # SharedPassword gate's predicate admits this browser. Mirrors the
  # pattern used for signed device cookies in
  # test/integration/rack_attack_test.rb — Rack::Test's cookie jar
  # doesn't expose `.signed`, so we mint via a real TestRequest jar and
  # set the resulting raw value as a plain cookie.
  def set_gate_cookie(code)
    ActionDispatch::TestRequest.create.cookie_jar.tap do |jar|
      jar.signed[Gated::COOKIE] = code
      cookies[Gated::COOKIE.to_s] = jar[Gated::COOKIE]
    end
  end

  # Plant a signed agent_pass cookie carrying an unexpired timestamp.
  # Same Rack::Test workaround as set_gate_cookie. Pass `expires_at:`
  # in the past to forge an expired cookie for negative-path tests.
  def set_agent_pass_cookie(expires_at: Agents::Token::EXPIRES_IN.from_now)
    ActionDispatch::TestRequest.create.cookie_jar.tap do |jar|
      jar.signed[CookieNames.agent_pass] = expires_at.to_i.to_s
      cookies[CookieNames.agent_pass.to_s] = jar[CookieNames.agent_pass]
    end
  end
end
