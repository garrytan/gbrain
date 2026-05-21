defmodule GBrain.Infra.Adapters.Fly.GraphQL do
  @moduledoc """
  GraphQL client for the Fly.io API at `https://api.fly.io/graphql`.

  Exists because some operations the Machines REST API
  (`api.machines.dev/v1`) doesn't expose live only on GraphQL —
  notably IP allocation (`allocateIpAddress`) and listing
  (`app.ipAddresses`). The `Adapters.Fly` Machines client handles
  everything else; this module is a focused sidekick for the IP
  surface, used by `ensure_app/1` to allocate per-tenant Flycast IPs
  and audit that nothing public ever shows up.

  ## Why a separate module

    * **Different host, different protocol.** Machines API is REST at
      `api.machines.dev/v1`; GraphQL at `api.fly.io/graphql`. Mixing
      them in one client muddies the response-shape handling.
    * **Different authn surface to maintain.** Same `FLY_API_TOKEN`
      bearer, but the GraphQL response shape (`{"data": …, "errors":
      […]}` vs. REST's status-coded body) wants its own error path.
    * **Boundary stays clean.** This is still inside
      `GBrain.Infra.Adapters.Fly.*`, so the existing top-level
      boundary rules carry through unchanged.

  ## Test injection

  Both public functions accept a `:transport` opt — a 2-arity fn
  `(query, variables) -> {:ok, body_map} | {:error, reason}`. Tests
  pass a stub that records calls and returns canned responses,
  matching the `:runner`-injection pattern used by other adapters.
  Default transport uses Req against the live endpoint.

  ## Idempotency

  `allocate_flycast_ip/2` is idempotent — Fly returns an
  "already allocated" error class when the IP exists; we re-query and
  return the existing address as `:ok`, so callers never have to
  branch on first-vs-subsequent invocation.
  """

  require Logger

  @endpoint "https://api.fly.io/graphql"

  @type transport :: (String.t(), map() -> {:ok, map()} | {:error, term()})
  @type ip :: %{type: String.t(), address: String.t()}

  @allocate_ip_mutation """
  mutation AllocateIpAddress($appId: ID!, $type: IPAddressType!) {
    allocateIpAddress(input: { appId: $appId, type: $type }) {
      ipAddress {
        address
        type
      }
    }
  }
  """

  @list_ips_query """
  query ListAppIps($appName: String!) {
    app(name: $appName) {
      ipAddresses {
        nodes {
          address
          type
        }
      }
    }
  }
  """

  @doc """
  Allocate a Flycast (`private_v6`) IP for an app. Idempotent — if
  Fly says it's already allocated, we re-query and return the
  existing address.

  Returns `{:ok, "fdaa:…"}` on success, `{:error, reason}` otherwise.

  ## Options

    * `:transport` — `{query, vars} -> {:ok, body} | {:error, reason}`.
      Default uses Req. Tests pass a stub.
  """
  @spec allocate_flycast_ip(String.t(), keyword()) :: {:ok, String.t()} | {:error, term()}
  def allocate_flycast_ip(app_name, opts \\ []) when is_binary(app_name) do
    transport = opts[:transport] || (&default_transport/2)
    vars = %{"appId" => app_name, "type" => "private_v6"}

    case transport.(@allocate_ip_mutation, vars) do
      {:ok, %{"data" => %{"allocateIpAddress" => %{"ipAddress" => %{"address" => addr}}}}}
      when is_binary(addr) ->
        {:ok, addr}

      {:ok, %{"errors" => errors}} when is_list(errors) ->
        if Enum.any?(errors, &already_allocated_error?/1) do
          # Fly tells us we already have one; fetch the existing
          # address so callers get the same shape on every call.
          fetch_existing_flycast(app_name, transport)
        else
          {:error, {:graphql_errors, errors}}
        end

      {:ok, body} ->
        {:error, {:unexpected_graphql_body, body}}

      {:error, _} = err ->
        err
    end
  end

  @doc """
  List every IP allocation on the app. Returns
  `{:ok, [%{type: "private_v6", address: "fdaa:…"}, …]}`.
  """
  @spec list_ip_addresses(String.t(), keyword()) :: {:ok, [ip()]} | {:error, term()}
  def list_ip_addresses(app_name, opts \\ []) when is_binary(app_name) do
    transport = opts[:transport] || (&default_transport/2)
    vars = %{"appName" => app_name}

    case transport.(@list_ips_query, vars) do
      {:ok, %{"data" => %{"app" => %{"ipAddresses" => %{"nodes" => nodes}}}}}
      when is_list(nodes) ->
        ips =
          Enum.map(nodes, fn n ->
            %{type: n["type"], address: n["address"]}
          end)

        {:ok, ips}

      {:ok, %{"data" => %{"app" => nil}}} ->
        # App not found per GraphQL.
        {:error, :app_not_found}

      {:ok, %{"errors" => errors}} when is_list(errors) ->
        {:error, {:graphql_errors, errors}}

      {:ok, body} ->
        {:error, {:unexpected_graphql_body, body}}

      {:error, _} = err ->
        err
    end
  end

  # ── Internals ──────────────────────────────────────────────────

  defp fetch_existing_flycast(app_name, transport) do
    case list_ip_addresses(app_name, transport: transport) do
      {:ok, ips} ->
        case Enum.find(ips, &(&1.type == "private_v6")) do
          %{address: addr} ->
            {:ok, addr}

          nil ->
            {:error, :no_private_v6_after_already_allocated_error}
        end

      {:error, _} = err ->
        err
    end
  end

  # GraphQL doesn't have a stable error code surface for "already
  # allocated"; Fly historically uses different phrasings. Match
  # generously.
  defp already_allocated_error?(%{"message" => msg}) when is_binary(msg) do
    Regex.match?(~r/already (allocated|exists)|duplicate/i, msg)
  end

  defp already_allocated_error?(_), do: false

  defp default_transport(query, vars) do
    body = %{"query" => query, "variables" => vars}

    case Req.post(@endpoint, [json: body, headers: headers()] ++ req_opts()) do
      {:ok, %{status: 200, body: body}} -> {:ok, body}
      {:ok, %{status: status, body: body}} -> {:error, %{status: status, body: body}}
      {:error, _} = err -> err
    end
  end

  # Per-call Req opts pulled from app env so tests can inject a
  # `plug: {Req.Test, name}` adapter without touching the call sites.
  # Mirrors the same injection point as the Machines REST client in
  # `GBrain.Infra.Adapters.Fly` — production reads `[]`.
  defp req_opts do
    Application.get_env(:gbrain, :fly_req_opts, [])
  end

  defp headers do
    [
      {"authorization", "Bearer #{api_token!()}"},
      {"content-type", "application/json"}
    ]
  end

  defp api_token! do
    Application.get_env(:gbrain, :fly, [])
    |> Keyword.get(:api_token) ||
      raise "Fly GraphQL: :api_token config required (FLY_API_TOKEN)"
  end
end
