# Staging deploy posture.
#
# `gates:` is the list of runtime gates active for this target. See
# `GBrain.Target.Manifest` and `GBrainWeb.Plugs.Gates`. Empty list =
# no gates, site behaves normally. Adding a gate requires the gate to
# be registered in `GBrain.Target.Manifest.@known_gates` and dispatched
# in `GBrainWeb.Plugs.Gates.gate_module/1`.
#
# `waitlist_auto_approve:` is the list of email patterns that bypass
# the waitlist queue. Two forms only:
#   * `*@<domain>` — any user at that domain
#   * `<exact@email>` — exact match
# Case-insensitive. Add specific email rows for one-off advisors /
# beta testers; use domain wildcards for whole teams.
#
# Currently: waitlist gate is on for the M2 dry run. Flip back to
# `gates: []` when staging needs to be a normal-mode dev target again.
%{
  gates: [:waitlist],
  waitlist_auto_approve: [
    "*@overton.xyz",
    "*@garryslist.org",
    "*@ycombinator.org"
  ]
}
