defmodule RuntimeImageSecurityTest do
  use ExUnit.Case, async: true

  @moduledoc """
  Static checks against the brain runtime image's network surface.

  Multi-tenant Linux production runs many brain containers on the
  same host (or 6PN in Fly). The previous (Phase 1) invariant said
  "loopback bind, no auth" — safe because nothing was reachable from
  outside the container.

  Phase 2 changes the bind so the mothership can reach the gateway
  over a private network (host loopback in dev via port-map; Fly 6PN
  in prod). The protection model moves to:

    - Gateway binds `lan` (not `loopback`) — reachable from the
      mothership-facing private interface.
    - Gateway requires shared-secret auth (`gateway.auth.mode: token`).
      No `--auth none` anywhere; no `gateway.auth.mode none` in
      config-set commands.
    - Entrypoint **fails fast** if `GATEWAY_AUTH_TOKEN` is missing —
      a regression to "we forgot to wire auth" must not silently
      degrade to no-auth.
    - Dockerfile still has no EXPOSE directives — port-mapping is
      driven by the adapter at run-time, not baked into the image.
    - supervisord still on a unix socket (no TCP control plane).
    - mDNS still off.

  See docs/plans/brain-control-channel.md → "Replacing
  runtime_image_security_test.exs".
  """

  @runtime_dir "docker/runtimes/openclaw"

  defp read!(name), do: File.read!(Path.join(@runtime_dir, name))

  test "Dockerfile has no EXPOSE directives" do
    refute read!("Dockerfile") =~ ~r/^\s*EXPOSE/m,
           "Runtime Dockerfile must not EXPOSE ports — port-mapping is driven by the adapter at provision time, not baked into the image."
  end

  test "openclaw gateway is configured to bind on lan (not loopback)" do
    entry = read!("entrypoint.sh")

    assert entry =~ ~s|"bind": "lan"|,
           "Phase 2 requires `gateway.bind: lan` so the mothership can reach the gateway over the private network. The entrypoint writes openclaw.json directly via jq — assert the lan binding survives that write. Don't regress to loopback — the mothership can't reach loopback inside a container."
  end

  test "supervisord does not pass --bind / --auth flags (config wins)" do
    conf = read!("supervisord.conf")

    refute conf =~ ~r/openclaw gateway run.*--bind/,
           "supervisord must not pass --bind: CLI flags override the openclaw.json config and would silently undo gateway.bind=lan."

    refute conf =~ ~r/openclaw gateway run.*--auth/,
           "supervisord must not pass --auth: CLI flags override the openclaw.json config and would silently undo gateway.auth.mode=token."
  end

  test "gateway requires token auth (no auth=none anywhere)" do
    entry = read!("entrypoint.sh")
    conf = read!("supervisord.conf")

    assert entry =~ ~s|"mode": "token"|,
           "Entrypoint must enable token-mode auth on the gateway via the openclaw.json jq write. No fallback to `none`."

    refute entry =~ ~r/"mode"\s*:\s*"none"/,
           "Don't set gateway.auth.mode to none — Phase 2 invariant."

    refute conf =~ ~r/--auth\s+none/,
           "Don't pass --auth none in supervisord — Phase 2 invariant."
  end

  test "entrypoint fails fast if GATEWAY_AUTH_TOKEN is unset" do
    entry = read!("entrypoint.sh")

    assert entry =~ ~r/GATEWAY_AUTH_TOKEN/,
           "Entrypoint must consume GATEWAY_AUTH_TOKEN from env (passed by Harnesses.provision/1)."

    # Stronger: the FATAL message has to mention the env var so an
    # operator hitting this in logs knows what's missing.
    assert entry =~ ~r/FATAL.*GATEWAY_AUTH_TOKEN/,
           "Missing-token failure must mention GATEWAY_AUTH_TOKEN by name in its FATAL line."
  end

  test "supervisord exposes no control socket (unix or TCP)" do
    # The unix_http_server / supervisorctl / [include] /data/supervisord.d
    # blocks were removed when recipe-side scheduling moved to
    # `openclaw cron`. Recipes no longer write supervisord configs at
    # runtime, and the in-container CLI no longer talks to supervisord
    # directly. Without a control socket there's no surface to attack
    # via supervisorctl — closing it shrinks the runtime's blast radius.
    conf = read!("supervisord.conf")

    refute conf =~ ~r/\[unix_http_server\]/,
           "supervisord control socket must stay closed — recipe scheduling is on openclaw cron."

    refute conf =~ ~r/\[supervisorctl\]/,
           "supervisorctl block must stay removed — no remote control of supervisord from in-container."

    refute conf =~ ~r/inet_http_server/,
           "Never expose supervisord over TCP."

    # Anchor at line start so we match an actual config section header,
    # not the comment block that explains why this is gone.
    refute conf =~ ~r/^\[include\]/m,
           "supervisord [include] section must stay removed — no per-tenant config injection."
  end

  test "entrypoint disables mDNS broadcasting" do
    # Multicast DNS in a multi-tenant Docker environment leaks brain
    # presence to anything listening on the docker bridge.
    assert read!("entrypoint.sh") =~ ~s|"mdns": {"mode": "off"}|
  end

  test "Dockerfile strips workstation-only bundled skills at image build time" do
    # Openclaw ships with a workstation-flavored bundled catalog
    # (1Password CLI, Apple Notes, Bear, brew-installed tools, …) that
    # can't run in a Linux server runtime. We previously re-listed the
    # surviving subset in `skills.allowBundled` via the entrypoint
    # stomp — which silently shadowed openclaw's own catalog every
    # time it added a new skill. We now strip the desktop-only bins
    # at image build time (DESKTOP_ONLY_SKILLS arg in the Dockerfile)
    # so openclaw's bundled catalog reflects what's actually runnable.
    # Mothership stays out of the per-skill list entirely.
    dockerfile = read!("Dockerfile")

    assert dockerfile =~ "DESKTOP_ONLY_SKILLS",
           "Dockerfile must strip workstation-only skills at build time so openclaw's bundled catalog matches reality"
  end

  test "openclaw-to-gbrain-host plugin is vendored into the image" do
    # The brain's HTTP surface to the GBrain Host — serves
    # /gbrain/notes and /gbrain/cron (see docs/healthcheck.md for the
    # liveness side, which is separate). If the plugin isn't COPYed
    # into the image, the Host's workspace UI gets connection-refused
    # on every notes + cron read.
    dockerfile = read!("Dockerfile")
    assert dockerfile =~ "packages/openclaw-to-gbrain-host"

    assert dockerfile =~ "/opt/openclaw-plugins/openclaw-to-gbrain-host",
           "Plugin must be installed at the canonical path so the entrypoint can point plugins.load.paths at it."
  end

  test "entrypoint allowlists + load-paths the openclaw-to-gbrain-host plugin" do
    # The Dockerfile vendors the plugin into the image but openclaw
    # won't load it unless the entrypoint adds it to plugins.allow AND
    # points plugins.load.paths at its install dir. Both writes must
    # be present or the brain serves connection-refused on /gbrain/*.
    entry = read!("entrypoint.sh")

    assert entry =~ "openclaw-to-gbrain-host",
           "plugins.allow must include openclaw-to-gbrain-host"

    assert entry =~ ~s|"paths"|,
           "Must point plugins.load.paths at the in-image plugin install dir."

    assert entry =~ "/opt/openclaw-plugins/openclaw-to-gbrain-host",
           "plugins.load.paths must reference the canonical install path."
  end
end
