# Production deploy posture.
#
# `gates:` is the list of runtime gates active for this target. See
# `GBrain.Target.Manifest` and `GBrainWeb.Plugs.Gates`. Empty list =
# no gates, site behaves normally.
#
# `waitlist_auto_approve:` is the list of email patterns that bypass
# the waitlist queue. Two forms only:
#   * `*@<domain>` — any user at that domain
#   * `<exact@email>` — exact match
# Case-insensitive.
#
# Production launches behind the waitlist gate and stays there until
# we explicitly open the doors. The auto-approve list mirrors staging
# so internal users + invited partners land in the workspace
# immediately on first sign-in.
#
# This file is checked in BEFORE production has Fly app + credentials
# set up — it captures the deploy posture so the gate is on by
# default the day production deploys for real.
%{
  gates: [:waitlist],
  waitlist_auto_approve: [
    "*@overton.xyz",
    "*@garryslist.org",
    "*@ycombinator.org"
  ]
}
