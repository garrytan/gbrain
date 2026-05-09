defmodule GBrain.Memories do
  @moduledoc """
  Memories: the hosted-gbrain product surface. Customer label is
  "Brain" — every Memory is one tenant's gbrain instance running
  upstream `gbrain serve --http` in its own machine + volume.

  This context is the single seam between the mothership and a Memory.
  All MCP traffic (internal + external proxy), provisioning, and
  lifecycle calls go through here. Web modules and workers never
  reach into `GBrain.Infra.*` directly — same boundary rule that
  Harnesses follows.

  Memories are addressed by integer primary key. Adapters derive a
  string `name` for naming containers/machines/volumes from
  `memory.id` (`gbrain-m42` — the `m` keeps Memory machines visually
  distinct from Harness ones in `docker ps`).

  Phase 1 here is CRUD only — provisioning, MCP routing, and external
  proxy are layered in by later phases.
  """

  import Ecto.Query
  require Logger

  alias GBrain.Memories.{Memory, Entitlement, Machine, MachineFlyDetail, ExternalClient}
  alias GBrain.Orgs.Org
  alias GBrain.Repo
  alias GBrain.Infra.MachineAdapter

  # ── Memories ─────────────────────────────────────────────────────

  @spec create(Org.t(), map()) :: {:ok, Memory.t()} | {:error, Ecto.Changeset.t()}
  def create(%Org{id: org_id}, attrs) do
    attrs
    |> Map.put("org_id", org_id)
    |> Memory.create_changeset()
    |> Repo.insert()
  end

  @spec get(integer()) :: Memory.t() | nil
  def get(id), do: Repo.get(Memory, id)

  @spec get!(integer()) :: Memory.t()
  def get!(id), do: Repo.get!(Memory, id)

  @spec list_for_org(Org.t()) :: [Memory.t()]
  def list_for_org(%Org{id: org_id}) do
    from(m in Memory, where: m.org_id == ^org_id, order_by: [asc: m.name])
    |> Repo.all()
  end

  @doc "Memory plus its entitlement, machine, and machine_fly_detail (if any)."
  @spec with_runtime(Memory.t()) :: Memory.t()
  def with_runtime(%Memory{} = memory) do
    Repo.preload(memory, [:entitlement, machine: :fly_detail])
  end

  @doc """
  The string passed to compute adapters when naming the container,
  Fly machine, and volume. `m` prefix avoids name collisions with
  Harness machines (`gbrain-1` is already a Harness).
  """
  @spec adapter_name(Memory.t()) :: String.t()
  def adapter_name(%Memory{id: id}) when is_integer(id), do: "gbrain-m#{id}"

  @spec delete(Memory.t()) :: {:ok, Memory.t()} | {:error, Ecto.Changeset.t()}
  def delete(%Memory{} = memory) do
    Repo.delete(memory)
  end

  # ── Entitlements ─────────────────────────────────────────────────

  @spec record_entitlement(Memory.t(), String.t() | nil) ::
          {:ok, Entitlement.t()} | {:error, Ecto.Changeset.t()}
  def record_entitlement(%Memory{id: memory_id}, stripe_subscription_id) do
    case Repo.get_by(Entitlement, memory_id: memory_id) do
      nil ->
        %{memory_id: memory_id, stripe_subscription_id: stripe_subscription_id}
        |> Entitlement.changeset()
        |> Repo.insert()

      %Entitlement{} = existing ->
        existing
        |> Entitlement.update_changeset(%{stripe_subscription_id: stripe_subscription_id})
        |> Repo.update()
    end
  end

  @spec get_memory_by_subscription(String.t()) :: Memory.t() | nil
  def get_memory_by_subscription(stripe_subscription_id) when is_binary(stripe_subscription_id) do
    from(m in Memory,
      join: e in Entitlement,
      on: e.memory_id == m.id,
      where: e.stripe_subscription_id == ^stripe_subscription_id
    )
    |> Repo.one()
  end

  # ── Machines ─────────────────────────────────────────────────────

  @doc "The current Machine row for a memory (1:1) or nil."
  @spec current_machine(Memory.t()) :: Machine.t() | nil
  def current_machine(%Memory{id: memory_id}), do: Repo.get_by(Machine, memory_id: memory_id)

  @doc """
  Provision a Memory's compute via the configured `MachineAdapter`.
  Creates the volume + machine, stamps the upstream-config env,
  records the external_id, transitions to `:running`, then runs the
  pairing step that mints OAuth client_credentials on the upstream
  gbrain instance.

  Idempotent for already-provisioned memories — returns the running
  machine without re-running the adapter.
  """
  @spec provision(Memory.t()) :: {:ok, Machine.t()} | {:error, term()}
  def provision(%Memory{} = memory) do
    adapter = MachineAdapter.adapter()
    adapter_kind = adapter_kind(adapter)
    name = adapter_name(memory)
    tenant_opts = adapter.per_call_opts(memory.id)
    plan = plan_for(memory)
    plan_opts = plan_opts(plan)
    labels = build_labels(memory)

    Logger.info("[memories] provisioning ##{memory.id} via #{adapter_kind}")

    with {:ok, machine} <- ensure_machine_record(memory, adapter_kind),
         {:ok, machine} <- transition_machine(machine, :provisioning),
         :ok <- adapter.ensure_app(memory.id),
         {:ok, %{id: volume_id}} <-
           adapter.create_volume(
             name,
             [labels: labels] ++ tenant_opts ++ plan_opts.volume
           ),
         {:ok, %{id: machine_external_id, endpoint: endpoint}} <-
           adapter.create_machine(
             name,
             [
               env: build_env(memory, endpoint_url(adapter_kind, memory)),
               labels: labels,
               volume_id: volume_id
             ] ++
               tenant_opts ++
               plan_opts.machine
           ),
         {:ok, machine} <- store_external_id(machine, machine_external_id),
         {:ok, machine} <- transition_machine(machine, :running),
         :ok <-
           upsert_adapter_details(machine, adapter_kind, memory, %{
             machine_external_id: machine_external_id,
             volume_id: volume_id,
             endpoint: endpoint
           }),
         :ok <- GBrain.Memories.Pairing.ensure_paired(memory) do
      Logger.info("[memories] memory ##{memory.id} running")
      {:ok, machine}
    else
      {:error, reason} = err ->
        Logger.error("[memories] provisioning ##{memory.id} failed: #{inspect(reason)}")

        case current_machine(memory) do
          %Machine{} = machine -> _ = transition_machine(machine, :degraded)
          _ -> :ok
        end

        err

      other ->
        other
    end
  end

  @doc """
  Enqueue an Oban job to provision this memory. Used by the checkout
  success handler — keeps web layers from importing the worker module
  directly.
  """
  @spec enqueue_provision(Memory.t()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def enqueue_provision(%Memory{id: id}) do
    %{memory_id: id}
    |> GBrain.Workers.ProvisionMemory.new()
    |> Oban.insert()
  end

  defp ensure_machine_record(%Memory{id: memory_id}, adapter_kind) do
    case Repo.get_by(Machine, memory_id: memory_id) do
      %Machine{} = existing ->
        {:ok, existing}

      nil ->
        %{memory_id: memory_id, adapter: adapter_kind, status: :pending}
        |> Machine.create_changeset()
        |> Repo.insert()
    end
  end

  defp transition_machine(%Machine{} = machine, target) do
    machine
    |> Machine.transition_changeset(target)
    |> Repo.update()
  end

  defp store_external_id(%Machine{} = machine, external_id) when is_binary(external_id) do
    machine
    |> Machine.external_id_changeset(external_id)
    |> Repo.update()
  end

  defp store_external_id(machine, _), do: {:ok, machine}

  defp upsert_adapter_details(%Machine{id: machine_id}, :fly, %Memory{id: memory_id}, %{
         machine_external_id: external_id,
         volume_id: volume_id,
         endpoint: endpoint
       }) do
    private_host = endpoint && Map.get(endpoint, :host)

    attrs = %{
      machine_id: machine_id,
      app_name: GBrain.Infra.Adapters.Fly.Safety.tenant_app_name!(memory_id),
      fly_machine_id: external_id,
      volume_id: volume_id,
      private_host: private_host
    }

    case Repo.get_by(MachineFlyDetail, machine_id: machine_id) do
      nil ->
        case attrs |> MachineFlyDetail.changeset() |> Repo.insert() do
          {:ok, _} -> :ok
          {:error, changeset} -> {:error, changeset}
        end

      %MachineFlyDetail{} = existing ->
        case existing |> MachineFlyDetail.update_changeset(attrs) |> Repo.update() do
          {:ok, _} -> :ok
          {:error, changeset} -> {:error, changeset}
        end
    end
  end

  defp upsert_adapter_details(%Machine{}, :docker, %Memory{}, _), do: :ok

  defp build_labels(%Memory{id: id}) do
    [
      {"app", "gbrain"},
      {"gbrain.memory_id", Integer.to_string(id)}
    ]
  end

  # The PUBLIC_URL the upstream gbrain serves at — must match what
  # external clients hit so OAuth issuer validation passes. In dev
  # we route through the mothership; in prod the mothership is
  # https://gbrain.io and Memory machines are reachable at
  # https://<host>/brains/<id>/mcp via the proxy plug.
  defp endpoint_url(:docker, %Memory{id: id}), do: "http://localhost:#{4300 + id}"

  defp endpoint_url(:fly, %Memory{id: id}) do
    base = System.get_env("GBRAIN_PUBLIC_URL", "https://gbrain.io")
    "#{base}/brains/#{id}/mcp"
  end

  defp build_env(%Memory{}, public_url) do
    [
      {"PUBLIC_URL", public_url}
    ]
  end

  defp adapter_kind(GBrain.Infra.Adapters.Docker), do: :docker
  defp adapter_kind(GBrain.Infra.Adapters.Fly), do: :fly
  defp adapter_kind(_), do: :docker

  defp plan_for(%Memory{}) do
    case GBrain.Plans.get("brain-starter") do
      nil -> raise "brain-starter plan missing — add priv/plans/brain-starter/plan.md"
      plan -> plan
    end
  end

  defp plan_opts(plan) do
    %{
      machine: [
        image: plan.docker.image,
        size: plan.fly.size,
        memory_mb: plan.fly.memory_mb
      ],
      volume: [size_gb: plan.fly.volume_gb]
    }
  end

  # ── MCP — internal calls from the mothership ─────────────────────

  @doc """
  Call an MCP tool on a memory's upstream gbrain instance using the
  mothership-owned client_credentials. Mints a fresh access token per
  call (3600s TTL — token caching is a follow-up). Returns the
  `result` field from the JSON-RPC response, or `{:error, reason}` on
  protocol/transport/auth failures.
  """
  @spec mcp_call(Memory.t(), String.t(), map()) :: {:ok, term()} | {:error, term()}
  def mcp_call(%Memory{} = memory, tool_name, arguments \\ %{}) do
    with {:ok, %Machine{} = machine} <- fetch_machine(memory),
         {:ok, base_url} <- machine_base_url(memory),
         {:ok, access_token} <- mint_access_token(base_url, machine) do
      body = %{
        jsonrpc: "2.0",
        id: System.unique_integer([:positive]),
        method: "tools/call",
        params: %{name: tool_name, arguments: arguments}
      }

      case Req.post(
             url: "#{base_url}/mcp",
             headers: [
               {"authorization", "Bearer #{access_token}"},
               # Server enforces both — refuses requests that advertise
               # only one. We always parse the SSE body shape.
               {"accept", "application/json, text/event-stream"}
             ],
             json: body,
             receive_timeout: 15_000
           ) do
        {:ok, %Req.Response{status: 200, body: body}} ->
          decode_mcp_response(body)

        {:ok, %Req.Response{status: status, body: body}} ->
          {:error, {:mcp_http_error, status, body}}

        {:error, reason} ->
          {:error, {:mcp_request_failed, reason}}
      end
    end
  end

  @doc "List pages in a memory. Returns a list of page metadata maps."
  @spec list_pages(Memory.t(), keyword()) :: {:ok, [map()]} | {:error, term()}
  def list_pages(%Memory{} = memory, opts \\ []) do
    args = Map.new(opts)

    case mcp_call(memory, "list_pages", args) do
      {:ok, %{"content" => [%{"text" => json} | _]}} -> Jason.decode(json)
      {:ok, list} when is_list(list) -> {:ok, list}
      err -> err
    end
  end

  @doc "Fetch a single page by slug."
  @spec get_page(Memory.t(), String.t()) :: {:ok, map()} | {:error, term()}
  def get_page(%Memory{} = memory, slug) when is_binary(slug) do
    case mcp_call(memory, "get_page", %{slug: slug}) do
      {:ok, %{"content" => [%{"text" => json} | _]}} -> Jason.decode(json)
      {:ok, page} when is_map(page) -> {:ok, page}
      err -> err
    end
  end

  # The upstream MCP server returns its JSON-RPC body wrapped in SSE
  # frames (`event: message\ndata: {...}\n\n`). Pull the data line out
  # and decode. Bare-JSON bodies (Req decoded) fall through unchanged.
  defp decode_mcp_response(body) when is_map(body) do
    extract_jsonrpc(body)
  end

  defp decode_mcp_response(body) when is_binary(body) do
    body
    |> String.split("\n", trim: true)
    |> Enum.find_value(fn
      "data: " <> json -> {:ok, json}
      _ -> nil
    end)
    |> case do
      {:ok, json} ->
        case Jason.decode(json) do
          {:ok, decoded} -> extract_jsonrpc(decoded)
          err -> err
        end

      _ ->
        {:error, {:mcp_unparseable_body, body}}
    end
  end

  defp extract_jsonrpc(%{"result" => result}), do: {:ok, result}
  defp extract_jsonrpc(%{"error" => err}), do: {:error, {:mcp_error, err}}
  defp extract_jsonrpc(other), do: {:error, {:mcp_unexpected_shape, other}}

  defp fetch_machine(%Memory{} = memory) do
    case current_machine(memory) do
      %Machine{internal_client_id: id} = m when is_binary(id) and id != "" ->
        {:ok, m}

      %Machine{} ->
        {:error, :not_paired}

      nil ->
        {:error, :no_machine}
    end
  end

  defp machine_base_url(%Memory{} = memory) do
    adapter = MachineAdapter.adapter()
    name = adapter_name(memory)
    tenant_opts = adapter.per_call_opts(memory.id)

    case adapter.endpoint_for(name, tenant_opts) do
      {:ok, %{host: host, port: port}} -> {:ok, "http://#{host}:#{port}"}
      err -> err
    end
  end

  defp mint_access_token(base_url, %Machine{
         internal_client_id: client_id,
         internal_client_secret_enc: client_secret
       }) do
    case Req.post(
           url: "#{base_url}/token",
           form: [
             grant_type: "client_credentials",
             client_id: client_id,
             client_secret: client_secret,
             scope: "read write"
           ],
           receive_timeout: 5_000
         ) do
      {:ok, %Req.Response{status: 200, body: %{"access_token" => token}}} ->
        {:ok, token}

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:token_exchange_failed, status, body}}

      {:error, reason} ->
        {:error, {:token_exchange_request, reason}}
    end
  end

  # ── External clients ─────────────────────────────────────────────

  @spec list_external_clients(Memory.t()) :: [ExternalClient.t()]
  def list_external_clients(%Memory{id: memory_id}) do
    from(c in ExternalClient,
      where: c.memory_id == ^memory_id and is_nil(c.revoked_at),
      order_by: [asc: c.name]
    )
    |> Repo.all()
  end
end
