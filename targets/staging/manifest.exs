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
# Waitlist gate re-engaged 2026-05-18 — staging is a working
# environment for the team + partner orgs, not a public preview.
# Anyone signing in with a non-allow-listed email lands at
# /waitlist/status. Admins (see `:admin_emails` config) pass
# through unconditionally. Production stays open.
%{
  gates: [:waitlist],
  waitlist_auto_approve: [
    "*@overton.xyz",
    "*@garryslist.org",
    # Exact-match bypasses so Brad can test multi-account switching
    # without auto-approving the whole gmail.com / rocketship.io
    # spaces.
    "bradgessler@gmail.com",
    "brad@rocketship.io"
  ]
}
