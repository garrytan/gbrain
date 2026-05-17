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
  # Waitlist gate lifted 2026-05-16 once BYOK smoke completed on
  # staging end-to-end. Anyone with a Google account can sign in
  # at gbrain.io and pick Explorer / Researcher / Savant via Stripe.
  # BYOK plans stay invite-only (minted via `/gratis/:token`).
  gates: [],
  waitlist_auto_approve: [
    "*@overton.xyz",
    "*@garryslist.org",
    "*@ycombinator.org"
  ],

  # Plan files hardcode `registry.fly.io/gbrain-runtime-openclaw:latest`
  # because that's the canonical (staging-org-owned) registry path.
  # Production runs in its own Fly org which can't pull from staging's
  # private registry, so production tenants pull from a parallel
  # `-prod`-suffixed app in this org's registry. The override below
  # swaps the URL at machine-spec build time — see `Plans.docker_image/1`.
  runtime_image_overrides: %{
    "registry.fly.io/gbrain-runtime-openclaw:latest" =>
      "registry.fly.io/gbrain-runtime-openclaw-prod:latest"
  }
}
