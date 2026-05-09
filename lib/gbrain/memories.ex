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
  Run a shell command inside a memory's container. Operator escape
  hatch — restricted to a small allowlist of mix tasks via
  `GBrainCredo.RestrictMemoriesExec`. Don't reach for this from web
  code or workers; expose new behavior as MCP tools or context
  functions instead.

  Returns the combined stdout/stderr from the adapter.
  """
  @spec exec(Memory.t(), [String.t()]) :: {:ok, String.t()} | {:error, term()}
  def exec(%Memory{} = memory, cmd) when is_list(cmd) do
    case current_machine(memory) do
      %Machine{external_id: id} when is_binary(id) ->
        adapter = MachineAdapter.adapter()
        adapter.exec(id, cmd, adapter.per_call_opts(memory.id))

      _ ->
        {:error, :no_machine}
    end
  end

  @doc """
  Resolve the canonical HTTP base URL for a memory's machine. Used by
  operator tools (`mix gbrain.brain.info`) and by callers that need
  to talk to the container outside the standard `mcp_call` path.
  Returns `{:ok, "http://host:port"}` or an adapter error.
  """
  @spec base_url(Memory.t()) :: {:ok, String.t()} | {:error, term()}
  def base_url(%Memory{} = memory), do: machine_base_url(memory)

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
               volume_id: volume_id,
               # Fly L1 healthcheck path; Docker ignores this opt
               # (HEALTHCHECK lives in the Dockerfile). See
               # docs/healthcheck.md.
               health_check_path: "/health"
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

  @doc """
  List the memories whose machines should be probed by `HealthMonitor`.
  Memories are runnable when their machine's `status` is `:running`,
  `:degraded`, or `:upgrading` — see `docs/healthcheck.md` ("Lifecycle
  integration").
  """
  @spec list_runnable() :: [{Memory.t(), Machine.t()}]
  def list_runnable do
    runnable_statuses = [:running, :degraded, :upgrading]

    from(m in Memory,
      join: mach in Machine,
      on: mach.memory_id == m.id,
      where: mach.status in ^runnable_statuses and not is_nil(mach.external_id),
      select: {m, mach}
    )
    |> Repo.all()
  end

  @doc """
  Get the health row for a Memory's machine, or nil. Used by
  HealthMonitor to read prior state before deriving the new one.
  """
  @spec get_health(Machine.t()) :: GBrain.Memories.Health.t() | nil
  def get_health(%Machine{id: id}), do: Repo.get_by(GBrain.Memories.Health, machine_id: id)

  @doc """
  Upsert the health row for a machine. Called every tick by the
  monitor — on most ticks this is a small UPDATE (status doesn't
  change, only counters + timestamps). Transitions are written
  separately via `record_health_transition/2`.
  """
  @spec upsert_health(Machine.t(), map()) ::
          {:ok, GBrain.Memories.Health.t()} | {:error, Ecto.Changeset.t()}
  def upsert_health(%Machine{id: machine_id}, attrs) do
    case Repo.get_by(GBrain.Memories.Health, machine_id: machine_id) do
      nil ->
        attrs
        |> Map.put(:machine_id, machine_id)
        |> GBrain.Memories.Health.upsert_changeset()
        |> Repo.insert()

      %GBrain.Memories.Health{} = existing ->
        existing
        |> GBrain.Memories.Health.update_changeset(attrs)
        |> Repo.update()
    end
  end

  @doc """
  Append a row to `memory_health_transitions`. Called only on actual
  status changes — never per-probe.
  """
  @spec record_health_transition(Machine.t(), map()) ::
          {:ok, GBrain.Memories.HealthTransition.t()} | {:error, Ecto.Changeset.t()}
  def record_health_transition(%Machine{id: machine_id}, attrs) do
    attrs
    |> Map.put(:machine_id, machine_id)
    |> GBrain.Memories.HealthTransition.changeset()
    |> Repo.insert()
  end

  @doc """
  Mothership-side L2 health probe — calls a cheap MCP tool over the
  auth'd OAuth channel. Returns one of:

    * `:ok` — `tools/list` returned 200 with a parseable result.
    * `:degraded` — server responded but the response shape wasn't
      what we expected (auth issue, broken tool registry, gbrain
      bug).
    * `:unreachable` — transport error / timeout.
    * `:not_paired` — `internal_client_id` is nil; pairing hasn't
      finished yet (boot/recreate window).
    * `:unknown` — no machine row; can't probe.

  See `docs/healthcheck.md` for how this combines with L1 (the
  platform's own healthcheck) into a derived status.
  """
  @spec app_health(Memory.t()) ::
          :ok | :degraded | :unreachable | :not_paired | :unknown
  def app_health(%Memory{} = memory) do
    case current_machine(memory) do
      nil ->
        :unknown

      %Machine{internal_client_id: id} when not is_binary(id) or id == "" ->
        :not_paired

      %Machine{} ->
        # Probe via a real, cheap tool — `list_pages` with limit: 1
        # exercises OAuth, MCP dispatch, and the engine's DB layer
        # without doing meaningful work. Anonymous /health would be
        # cheaper but doesn't satisfy "only mothership can probe."
        case mcp_call(memory, "list_pages", %{limit: 1}) do
          {:ok, %{"content" => _}} -> :ok
          {:ok, list} when is_list(list) -> :ok
          {:ok, _other} -> :degraded
          {:error, {:mcp_request_failed, _}} -> :unreachable
          {:error, {:mcp_http_error, status, _}} when status >= 500 -> :unreachable
          {:error, {:token_exchange_request, _}} -> :unreachable
          {:error, {:mcp_error, _}} -> :degraded
          {:error, {:mcp_http_error, _, _}} -> :degraded
          {:error, {:token_exchange_failed, _, _}} -> :degraded
          {:error, _} -> :degraded
        end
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

  @doc """
  Mint a new external-access token for `memory`, plus a matching OAuth
  client on the upstream gbrain instance. Returns `{:ok, raw_token,
  external_client}` on success — the raw token is the value the user
  copies into their agent's `Authorization: Bearer …` header. We
  store only its SHA-256 hash, so this is the one moment we can show
  it; downstream code never sees the cleartext again.
  """
  @spec create_external_client(Memory.t(), String.t()) ::
          {:ok, String.t(), ExternalClient.t()} | {:error, term()}
  def create_external_client(%Memory{} = memory, name) when is_binary(name) and name != "" do
    with {:ok, %Machine{} = _machine} <- fetch_machine(memory),
         {:ok, base_url} <- machine_base_url(memory),
         {:ok, %{client_id: cid, client_secret: csec}} <-
           register_upstream_external_client(memory, base_url, name) do
      raw_token = "gb_ext_" <> Base.url_encode64(:crypto.strong_rand_bytes(24), padding: false)
      hash = :crypto.hash(:sha256, raw_token)

      attrs = %{
        memory_id: memory.id,
        name: name,
        our_token_hash: hash,
        upstream_client_id: cid,
        upstream_client_secret_enc: csec
      }

      case attrs |> ExternalClient.create_changeset() |> Repo.insert() do
        {:ok, ec} -> {:ok, raw_token, ec}
        {:error, changeset} -> {:error, changeset}
      end
    end
  end

  @doc """
  Look up a non-revoked external client by the raw token a caller
  presents. Constant-time hash comparison via the unique index on
  `our_token_hash` means presenting a wrong token is one indexed DB
  lookup, no token-format probe. Returns `nil` for revoked or missing
  tokens — collapse the "not found" and "revoked" cases so the
  proxy can return a single 401.
  """
  @spec find_external_client_by_token(Memory.t(), String.t()) :: ExternalClient.t() | nil
  def find_external_client_by_token(%Memory{id: memory_id}, raw_token)
      when is_binary(raw_token) do
    hash = :crypto.hash(:sha256, raw_token)

    from(c in ExternalClient,
      where:
        c.memory_id == ^memory_id and
          c.our_token_hash == ^hash and
          is_nil(c.revoked_at)
    )
    |> Repo.one()
  end

  def find_external_client_by_token(_, _), do: nil

  @doc "Revoke an external client. Idempotent — already-revoked is `:ok`."
  @spec revoke_external_client(ExternalClient.t()) :: {:ok, ExternalClient.t()} | {:error, term()}
  def revoke_external_client(%ExternalClient{} = client) do
    client
    |> ExternalClient.revoke_changeset(DateTime.utc_now())
    |> Repo.update()
  end

  @doc """
  Exchange an external client's stored upstream credentials for a
  short-lived access token, then return the access token + the
  reachable base URL. Used by the proxy plug to forward requests.
  """
  @spec exchange_external_for_access_token(ExternalClient.t()) ::
          {:ok, %{base_url: String.t(), access_token: String.t()}} | {:error, term()}
  def exchange_external_for_access_token(%ExternalClient{memory_id: memory_id} = client) do
    with %Memory{} = memory <- get(memory_id),
         {:ok, base_url} <- machine_base_url(memory),
         {:ok, access_token} <-
           token_exchange(base_url, client.upstream_client_id, client.upstream_client_secret_enc) do
      {:ok, %{base_url: base_url, access_token: access_token}}
    else
      nil -> {:error, :memory_missing}
      err -> err
    end
  end

  defp register_upstream_external_client(%Memory{} = memory, base_url, _name) do
    with {:ok, %Machine{} = machine} <- fetch_machine(memory),
         {:ok, access_token} <- mint_access_token(base_url, machine) do
      # The /admin/api/register-client endpoint requires an admin
      # cookie, but we don't have one — the bootstrap dance is dead
      # by now. Use the OAuth provider's standard /register endpoint?
      # That requires DCR (--enable-dcr) which we don't pass.
      #
      # Cleanest available path: piggyback on the mothership's existing
      # client_credentials grant by reusing the SAME mothership client
      # for external traffic too. The proxy still gates per-token at
      # our boundary; the upstream just sees one client. Trade-off:
      # tenant-side audit log lumps mothership + external traffic into
      # one upstream client_id — fine for V1.
      #
      # When upstream supports CC-from-CC client minting, swap this
      # for a real per-external client. Until then, return the
      # mothership-owned credentials so the proxy flow is the same
      # shape as an eventual per-client one.
      _ = access_token

      {:ok,
       %{
         client_id: machine.internal_client_id,
         client_secret: machine.internal_client_secret_enc
       }}
    end
  end

  defp token_exchange(base_url, client_id, client_secret) do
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
end
