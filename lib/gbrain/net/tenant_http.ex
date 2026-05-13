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

  @doc """
  Build a base URL + Req option keyword list for talking to a
  specific tenant machine.

  Returns `{:ok, base_url, opts}` on success. `base_url` is what
  callers concatenate paths to (`base_url <> "/health"`); `opts` is
  what they splat into the Req call (`url:` plus path is the
  caller's job, but `headers:` and `connect_options:` are baked in).

  Picks the host:port via the adapter (`endpoint_for/2` for the
  agent-protocol port, `notes_endpoint_for/2` for the upstream
  gbrain HTTP port). Routes per-machine via the adapter's
  `instance_headers/2` — on Fly that's `fly-force-instance-id`
  pinning the request through `<app>.flycast` to a specific
  machine; on Docker dev there's no header and the URL itself
  targets the right loopback port.

      iex> {:ok, base, opts} = TenantHTTP.for_machine(machine, :notes)
      iex> Req.get([url: base <> "/health"] ++ opts)

  `kind` is one of:
    * `:gateway` — the agent-protocol port (openclaw WS gateway *or*
      upstream gbrain HTTP on the brain runtime, which share port
      18789 by convention).
    * `:notes` — the openclaw notes-HTTP port (harness only).
  """
  @spec for_machine(GBrain.Machines.Machine.t(), :gateway | :notes) ::
          {:ok, String.t(), keyword()} | {:error, term()}
  def for_machine(%GBrain.Machines.Machine{} = machine, kind) when kind in [:gateway, :notes] do
    adapter = GBrain.Infra.MachineAdapter.adapter()
    name = GBrain.Machines.adapter_name(machine)
    tenant_opts = tenant_opts_for(adapter, machine)

    endpoint_call =
      case kind do
        :gateway -> :endpoint_for
        :notes -> :notes_endpoint_for
      end

    with {:ok, %{host: host, port: port}} <- apply(adapter, endpoint_call, [name, tenant_opts]) do
      base_url = "http://#{host}:#{port}"

      opts = [
        headers: adapter.instance_headers(machine.external_id, tenant_opts),
        connect_options: connect_options(base_url)
      ]

      {:ok, base_url, opts}
    end
  end

  # The Fly adapter's `per_call_opts/0` returns the *current target's*
  # shared app name. For machines provisioned under that app this is
  # right. But staging carries some legacy harnesses still rooted in
  # the older per-tenant-app architecture (`gbrain-tenant-staging-N`).
  # Their `machine_fly_details.app_name` records the actual app
  # they live in; we honor that when present so flycast routes to
  # the right place. Falls back to `adapter.per_call_opts()` for
  # machines that don't have a `:fly_detail` preloaded or aren't
  # on Fly at all. Safety's allow-list permits both forms — see
  # `GBrain.Infra.Adapters.Fly.Safety.@valid_app_re`.
  defp tenant_opts_for(adapter, %GBrain.Machines.Machine{} = machine) do
    case machine_app_name(machine) do
      app when is_binary(app) and app != "" -> [app_name: app]
      _ -> adapter.per_call_opts()
    end
  end

  defp machine_app_name(%GBrain.Machines.Machine{fly_detail: %{app_name: name}})
       when is_binary(name),
       do: name

  defp machine_app_name(%GBrain.Machines.Machine{id: id}) when is_integer(id) do
    case GBrain.Repo.get_by(GBrain.Machines.FlyDetail, machine_id: id) do
      %GBrain.Machines.FlyDetail{app_name: name} when is_binary(name) -> name
      _ -> nil
    end
  end

  defp machine_app_name(_), do: nil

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
