# frozen_string_literal: true

require "test_helper"

class Outlets::Gates::AdminOnlyTest < ActiveSupport::TestCase
  setup { @gate = Outlets::Gates::AdminOnly.new }

  test "admits admin users" do
    assert @gate.admits?(user: stub(admin?: true), cookies: {})
  end

  test "rejects non-admin users" do
    refute @gate.admits?(user: stub(admin?: false), cookies: {})
  end

  test "rejects anonymous visitors" do
    refute @gate.admits?(user: nil, cookies: {})
  end

  test "ignores cookie state" do
    refute @gate.admits?(user: nil, cookies: { Gated::COOKIE => "true" })
  end

  test "agent_bypassable? is true (this gate is staging access-control)" do
    # AdminOnly's whole purpose is staging visibility control. The
    # agent door is the official primitive for letting headless
    # tooling reach staging — bypass IS the design intent here.
    # Other gate types (SharedPassword on prod, EmailAllowlist) are
    # real perimeters and stay non-bypassable.
    assert @gate.agent_bypassable?
  end
end
