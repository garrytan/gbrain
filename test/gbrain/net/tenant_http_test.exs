defmodule GBrain.Net.TenantHTTPTest do
  @moduledoc """
  Pins dual-stack DNS-detection that keeps mothership→tenant HTTP
  working across IPv6-only Fly (.flycast) AND IPv4 dev
  (host.docker.internal). Got bitten by this once already (May 2026 —
  every tenant on `gbrain-tenant-staging-*.flycast` flipped to
  Unreachable because Req's default `:inet` resolver returned
  `:nxdomain` on AAAA-only hostnames). The lesson: hardcoded
  per-target detection is brittle, dynamic resolution isn't.
  """
  use ExUnit.Case, async: true

  alias GBrain.Net.TenantHTTP

  describe "connect_options/1 — IPv6 vs IPv4 detection" do
    test "literal IPv6 address → inet6: true" do
      assert TenantHTTP.connect_options("http://[fdaa::1]:18789/health") ==
               [transport_opts: [inet6: true]]
    end

    test "literal IPv4 address → no hint" do
      assert TenantHTTP.connect_options("http://127.0.0.1:4300/health") == []
    end

    test "DNS-resolved IPv6-capable host (localhost) → inet6: true" do
      # `localhost` resolves to ::1 AND 127.0.0.1 on essentially every
      # OS we run on. Real OS resolver, no mock — that's the point of
      # this whole helper.
      assert TenantHTTP.connect_options("http://localhost:4300/inference/foo") ==
               [transport_opts: [inet6: true]]
    end

    test "garbage / nil input returns the empty list" do
      assert TenantHTTP.connect_options(nil) == []
      assert TenantHTTP.connect_options(%URI{}) == []
      assert TenantHTTP.connect_options(%URI{host: ""}) == []
    end

    test "URI struct works identically to a string" do
      uri = URI.parse("http://[fdaa::1]:80/")
      assert TenantHTTP.connect_options(uri) == [transport_opts: [inet6: true]]
    end
  end

  describe "the bug class this fixes" do
    test "an unresolvable hostname returns no hint (caller falls through to IPv4 + its own error)" do
      # This name doesn't exist anywhere; AAAA lookup fails fast.
      # We return [] so the caller's downstream Req call surfaces a
      # real transport error, rather than us papering over it with
      # a forced IPv6 attempt that would fail the same way.
      assert TenantHTTP.connect_options("http://nope-definitely-not-real.invalid/") == []
    end
  end
end
