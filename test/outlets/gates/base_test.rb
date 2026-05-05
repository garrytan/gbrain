# frozen_string_literal: true

require "test_helper"

# The abstract gate is an interface. Subclasses MUST implement
# `admits?`. Pinning that contract here keeps a half-built gate
# type from silently degrading to "always closed" (or worse,
# "always open" if a future refactor flips the default).
class Outlets::Gates::BaseTest < ActiveSupport::TestCase
  test "admits? raises NotImplementedError" do
    assert_raises(NotImplementedError) do
      Outlets::Gates::Base.new.admits?(user: nil, cookies: {})
    end
  end

  test "agent_bypassable? defaults to false (gates are real perimeters)" do
    # Default-deny: a new gate type is opaque to the agent door unless
    # it explicitly opts in. This is the load-bearing default that
    # keeps SharedPassword (Root Access prod wall) and EmailAllowlist
    # from being silently disabled by the agent_pass cookie.
    refute Outlets::Gates::Base.new.agent_bypassable?
  end
end
