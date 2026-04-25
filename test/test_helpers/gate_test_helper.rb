# frozen_string_literal: true

# Block helpers for stubbing an outlet's gate during a test.
#
# Default outlet is Outlets::GarrysList — pass another outlet for
# explicit RA / multi-outlet scenarios.
#
#   with_gate(code: "test") { get root_path }                  # codeful gate
#   with_gate(Outlets::RootAccess, code: "yc") { ... }
#   with_gate(code: nil) { ... }                                # codeless wall
#   without_gate { ... }                                        # explicit "no gate"
module GateTestHelper
  def with_gate(outlet = Outlets::GarrysList, code: "test", **opts)
    outlet.stubs(:gate).returns(Outlets::Gate.new(code: code, **opts))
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
end
