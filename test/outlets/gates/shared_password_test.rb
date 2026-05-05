# frozen_string_literal: true

require "test_helper"

# Pins the SharedPassword admits? contract: signed-in visitors
# bypass; anonymous visitors only pass with the matching `:gated`
# cookie. Display attrs flow through to the prelaunch view.
class Outlets::Gates::SharedPasswordTest < ActiveSupport::TestCase
  test "exposes display attrs to the prelaunch view" do
    g = Outlets::Gates::SharedPassword.new(code: "x", headline: "H", subhead: "S", cta_label: "Go")
    assert_equal "x", g.code
    assert_equal "H", g.headline
    assert_equal "S", g.subhead
    assert_equal "Go", g.cta_label
  end

  test "admits any signed-in user, regardless of cookie state" do
    gate = Outlets::Gates::SharedPassword.new(code: "swordfish")
    assert gate.admits?(user: stub("user"), cookies: {})
  end

  test "admits anonymous visitor when signed cookie carries the gate's code" do
    gate = Outlets::Gates::SharedPassword.new(code: "swordfish")
    assert gate.admits?(user: nil, cookies: { Gated::COOKIE => "swordfish" })
  end

  test "rejects anonymous visitor without cookie" do
    gate = Outlets::Gates::SharedPassword.new(code: "swordfish")
    refute gate.admits?(user: nil, cookies: {})
  end

  test "rejects anonymous visitor with the legacy 'true' value (forged DevTools cookie)" do
    gate = Outlets::Gates::SharedPassword.new(code: "swordfish")
    refute gate.admits?(user: nil, cookies: { Gated::COOKIE => "true" })
  end

  test "rejects anonymous visitor whose cookie carries a different gate's code" do
    gate = Outlets::Gates::SharedPassword.new(code: "swordfish")
    refute gate.admits?(user: nil, cookies: { Gated::COOKIE => "ycombo" })
  end

  test "agent_bypassable? is false — Root Access prod wall must hold" do
    # SharedPassword is the production wall on root.ycombinator.com
    # (Outlets::RootAccess#gate). The agent door must NOT silently
    # disable it. Default-deny on Gates::Base + no opt-in here is
    # the load-bearing protection.
    refute Outlets::Gates::SharedPassword.new(code: "x").agent_bypassable?
  end
end
