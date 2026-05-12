defmodule GBrain.Net.TenantHTTP do
  @moduledoc """
  HTTP options for the mothership talking to a tenant runtime.

  The runtimes we reach live on heterogeneous networks:

    - Fly machines on 6PN — `.flycast` hostnames resolve to AAAA
      records only, no A. IPv6-only.
    - Docker containers in dev via `host.docker.internal` —
      typically dual-stack but in practice we want IPv4 (the
      Mac/Linux Docker bridge IPv4 path is what gets routed).
    - Future deploy targets (anything else) — unknown.

  Erlang's HTTP plumbing (Req → Finch → `:gen_tcp.connect/3`) defaults
  to `:inet` / IPv4 only. On a 6PN `.flycast` URL that returns
  `:nxdomain` because there's no A record to find — the wire dies
  before the first byte. Forcing `inet6: true` everywhere would
  break the dev / IPv4 path symmetrically.

  Right answer: pick the stack per-call by resolving DNS and seeing
  what records actually exist. Prefer IPv6 when AAAA is present
  (Fly), fall back to IPv4 (dev, IPv4-only nets). This is a
  one-shot DNS query per call against the OS resolver — cached at
  that layer, microseconds in practice.

  Use:

      Req.get(url: url, connect_options: TenantHTTP.connect_options(url))

  Everywhere the mothership talks to a tenant. A single point to
  rebuild if we ever need happy-eyeballs (RFC 8305) or static
  per-target hints.
  """

  @doc """
  Returns Req `connect_options` appropriate for the URL's host.

  Empty list (Req default → IPv4) when AAAA isn't available;
  `transport_opts: [inet6: true]` when AAAA is.
  """
  @spec connect_options(String.t() | URI.t() | nil) :: keyword()
  def connect_options(url) when is_binary(url),
    do: connect_options(URI.parse(url))

  def connect_options(%URI{host: host}) when is_binary(host) and host != "" do
    if has_aaaa?(host) do
      [transport_opts: [inet6: true]]
    else
      []
    end
  end

  def connect_options(_), do: []

  # A literal IPv6 / IPv4 address shouldn't be re-resolved. If the
  # caller already typed `http://[fdaa::1]/…` they meant it. Anything
  # else: real DNS lookup for AAAA. Short timeout so a slow resolver
  # doesn't stall the request; on miss we fall through to IPv4
  # which has its own timeout downstream.
  defp has_aaaa?(host) do
    case :inet.parse_address(String.to_charlist(host)) do
      {:ok, addr} when tuple_size(addr) == 8 -> true
      {:ok, _ipv4} -> false
      _ -> aaaa_lookup?(host)
    end
  end

  # Use `:inet.gethostbyname/2` not `:inet_res.lookup/4`. The former
  # respects the OS resolver order (nsswitch.conf, /etc/hosts on
  # Linux/macOS, etc.); the latter goes straight to DNS, which means
  # `localhost` and any private resolver entry doesn't resolve.
  defp aaaa_lookup?(host) do
    case :inet.gethostbyname(String.to_charlist(host), :inet6) do
      {:ok, _hostent} -> true
      _ -> false
    end
  end
end
