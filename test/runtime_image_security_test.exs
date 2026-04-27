defmodule RuntimeImageSecurityTest do
  use ExUnit.Case, async: true

  @moduledoc """
  Static checks against the brain runtime image's network surface.

  Multi-tenant Linux production runs many brain containers on the
  same host. Any port a container listens on outside loopback is a
  potential cross-tenant attack surface, and any port a Dockerfile
  EXPOSEs is a footgun (operators or compose-style configs may
  publish it). The current invariant is:

    - The Dockerfile has no EXPOSE directives.
    - The openclaw gateway binds loopback only (`--bind loopback`).
    - supervisord uses a unix socket (`/tmp/supervisor.sock`).

  These tests fail loudly if any of those regress. When Phase 2 lands
  (mothership-to-gateway WS), the bind config will need to change —
  update or remove these tests deliberately at that point, with a
  matching auth + token plan in place.
  """

  @runtime_dir "docker/gbrain-runtime"

  defp read!(name), do: File.read!(Path.join(@runtime_dir, name))

  test "Dockerfile has no EXPOSE directives" do
    refute read!("Dockerfile") =~ ~r/^\s*EXPOSE/m,
           "Runtime Dockerfile must not EXPOSE ports — every brain port is a tenant-isolation hazard."
  end

  test "openclaw gateway binds loopback only" do
    conf = read!("supervisord.conf")
    assert conf =~ ~r/openclaw gateway run.*--bind loopback/

    refute conf =~ ~r/--bind\s+0\.0\.0\.0/,
           "Don't bind the gateway on all interfaces — multi-tenant Linux means another tenant's container can reach it."

    refute conf =~ ~r/--bind\s+\*/,
           "Don't bind the gateway on a wildcard interface."
  end

  test "supervisord control socket is a unix socket, not TCP" do
    conf = read!("supervisord.conf")
    assert conf =~ ~r{file=/tmp/supervisor\.sock}

    refute conf =~ ~r/inet_http_server/,
           "Don't expose supervisord over TCP — keep it on the unix socket."
  end

  test "entrypoint disables mDNS broadcasting" do
    # Multicast DNS in a multi-tenant Docker environment leaks brain
    # presence to anything listening on the docker bridge.
    assert read!("entrypoint.sh") =~ "discovery.mdns.mode off"
  end
end
