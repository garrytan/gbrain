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
# Waitlist gate lifted 2026-05-16 — staging tracks the same open
# posture as production. Anyone signing in with Google lands in
# the workspace directly. BYOK harnesses are still invite-only
# via /gratis/:token.
%{
  gates: [],
  waitlist_auto_approve: [
    "*@overton.xyz",
    "*@garryslist.org",
    "*@ycombinator.org"
  ]
}
