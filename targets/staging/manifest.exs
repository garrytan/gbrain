# Staging deploy posture.
#
# `gates:` is the list of runtime gates active for this target. See
# `GBrain.Target.Manifest` and `GBrainWeb.Plugs.Gates`. Empty list =
# no gates, site behaves normally. Adding a gate requires the gate to
# be registered in `GBrain.Target.Manifest.@known_gates` and dispatched
# in `GBrainWeb.Plugs.Gates.gate_module/1`.
#
# Currently: waitlist gate is on for the M2 dry run. Flip back to
# `gates: []` when staging needs to be a normal-mode dev target again.
%{
  gates: [:waitlist]
}
