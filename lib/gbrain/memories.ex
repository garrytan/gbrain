defmodule GBrain.Memories do
  use Boundary,
    # Application context. Allowed to call into the parent `GBrain`
    # context (Machines, Repo, Plans, AgentControl, …) but NOT into
    # `GBrain.Infra` — compute lives behind `GBrain.Machines`. Any
    # call from `GBrain.Memories.*` to `GBrain.Infra.*` fails
    # `mix compile --warnings-as-errors`; refactor through
    # `Machines.http_*`, `Machines.exec`, `Machines.provision`, etc.
    deps: [GBrain],
    exports: [Memory, Entitlement, ExternalClient, MCPSessions, Pairing, TokenCache]

  @moduledoc """
  Memories: the hosted-gbrain product surface. Customer label is
  "Brain" — every Memory is one tenant's gbrain instance running
  upstream `gbrain serve --http` in its own machine + volume.

  This context is the single seam between the mothership and a Memory.
  All MCP traffic (internal + external proxy), provisioning, and
  lifecycle calls go through here.

  Memories are addressed by integer primary key. Adapters derive the
  string `name` for naming containers/machines/volumes from the
  unified `machines.id` (`gbrain-machine-<id>`).

  Pairing fields (`internal_client_id` / `internal_client_secret_enc`)
  live on the Memory row itself — they describe the upstream gbrain
  instance, which persists across container recreates as long as the
  volume sticks.
  """

  import Ecto.Query
  require Logger

  alias GBrain.Memories.{Memory, Entitlement, ExternalClient, TokenCache}
  alias GBrain.Machines
  alias GBrain.Machines.Machine
  alias GBrain.Orgs.Org
  alias GBrain.Repo

  # Upstream `gbrain serve --http` inside the brain container — hosts
  # both the OAuth `/token` surface and the `/mcp` endpoint. Distinct
  # from the harness's `@harness_gateway_port` (also 18789 by coincidence,
  # different workload). Adapters map this internal port onto a reachable
  # host:port via `Machines.http_*`.
  @brain_serve_port 18_789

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
  Every Memory, with its runtime preloaded. Used by `Fleet` to build
  cross-fleet reports (drift, recovery, etc.).
  """
  @spec list_all_with_runtime() :: [Memory.t()]
  def list_all_with_runtime do
    from(m in Memory, order_by: [asc: m.id])
    |> Repo.all()
    |> Repo.preload([:entitlement, machine: :fly_detail])
  end

  @doc """
  The Fly machine / Docker container name for the memory's compute.
  Thin wrapper around `Machines.adapter_name/1`. Raises if no
  machine is attached. Prefer `Machines.adapter_name(machine)` when
  you already have the machine in hand.
  """
  @spec adapter_name(Memory.t()) :: String.t()
  def adapter_name(%Memory{machine_id: id}) when is_integer(id),
    do: Machines.adapter_name(%GBrain.Machines.Machine{id: id})

  @doc """
  Rename a brain. Idempotent — passing the same name returns `{:ok, memory}`.
  """
  @spec rename(Memory.t(), String.t()) :: {:ok, Memory.t()} | {:error, Ecto.Changeset.t()}
  def rename(%Memory{} = memory, name) when is_binary(name) do
    memory
    |> Memory.update_changeset(%{"name" => name})
    |> Repo.update()
  end

  @doc """
  Destroy the brain end-to-end: cancel Stripe (unless opted out),
  tear down the machine + volume via the adapter, delete the memory
  row. Idempotent against already-destroyed rows.

  Mirrors `Harnesses.delete/2`. No PubSub broadcast because Memories
  don't have a subscriber today (the per-brain page reloads on
  destruction redirect).
  """
  @spec delete(Memory.t(), keyword()) :: :ok | {:error, term()}
  def delete(%Memory{} = memory, opts \\ []) do
    cancel_sub? = Keyword.get(opts, :cancel_subscription, true)
    confirmed_by = Keyword.get(opts, :confirmed_by_user_id)

    stripe_outcome =
      if cancel_sub?, do: maybe_cancel_subscription(memory), else: :skipped

    Logger.info(
      "[memories] destroying ##{memory.id} confirmed_by=#{inspect(confirmed_by)} stripe=#{inspect(stripe_outcome)}"
    )

    _ = destroy_machine(memory)

    case Repo.delete(memory) do
      {:ok, _} -> :ok
      {:error, _} = err -> err
    end
  end

  @doc """
  Tear down the brain's machine + volume via the adapter and delete
  the row. Idempotent — no-op when the brain has no machine attached.
  """
  @spec destroy_machine(Memory.t()) :: :ok | {:error, term()}
  def destroy_machine(%Memory{} = memory) do
    case current_machine(memory) do
      nil -> :ok
      %Machine{} = machine -> Machines.destroy(machine)
    end
  end

  defp maybe_cancel_subscription(%Memory{} = memory) do
    memory = Repo.preload(memory, :entitlement)

    case memory.entitlement do
      %Entitlement{stripe_subscription_id: sub_id} when is_binary(sub_id) ->
        case GBrain.Billing.Stripe.cancel_subscription(sub_id) do
          {:ok, _} -> :canceled
          {:error, reason} -> {:error, reason}
        end

      _ ->
        :no_subscription
    end
  end

  @doc """
  User-facing status atom for a brain. Mirrors
  `Harnesses.derive_status/2`. Lifecycle takes precedence when not
  `:running`; otherwise the live health observation maps in.
  """
  @spec derive_status(Memory.t(), DateTime.t()) :: atom()
  def derive_status(%Memory{} = memory, _now \\ DateTime.utc_now()) do
    case current_machine(memory) do
      nil ->
        :no_machine

      %Machine{status: lifecycle} when lifecycle != :running ->
        lifecycle

      %Machine{} = machine ->
        case Machines.get_health(machine) do
          %{status: :healthy} -> :running
          %{status: :degraded} -> :degraded
          %{status: :unreachable} -> :unreachable
          %{status: :starting} -> :running
          %{status: :unknown} -> :unreachable
          nil -> :running
        end
    end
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

  @doc "The current Machine row a memory points at, or nil."
  @spec current_machine(Memory.t()) :: Machine.t() | nil
  def current_machine(%Memory{machine_id: nil, id: id}) do
    case Repo.get(Memory, id) do
      nil -> nil
      %Memory{} = fresh -> Machines.current_machine_for(fresh)
    end
  end

  def current_machine(%Memory{} = memory), do: Machines.current_machine_for(memory)

  @doc """
  Run a shell command inside a memory's container. Operator escape
  hatch.
  """
  @spec exec(Memory.t(), [String.t()]) :: {:ok, String.t()} | {:error, term()}
  def exec(%Memory{} = memory, cmd) when is_list(cmd) do
    case current_machine(memory) do
      %Machine{} = machine -> Machines.exec(machine, cmd)
      _ -> {:error, :no_machine}
    end
  end

  @doc """
  Provision a Memory's compute through the Machines facade.
  """
  @spec provision(Memory.t()) :: {:ok, Machine.t()} | {:error, term()}
  def provision(%Memory{} = memory) do
    adapter_kind = Machines.adapter_kind()
    plan = plan_for(memory)

    Logger.info("[memories] provisioning ##{memory.id} via #{adapter_kind}")

    with {:ok, memory} <- ensure_machine_record(memory, adapter_kind),
         %Machine{} = machine <- current_machine(memory),
         {:ok, machine} <- transition_machine(machine, :provisioning),
         spec = build_spec(memory, machine, plan, adapter_kind),
         {:ok, machine} <- Machines.provision(machine, spec),
         {:ok, machine} <- transition_machine(machine, :running),
         :ok <- GBrain.Memories.Pairing.ensure_paired(memory) do
      Logger.info("[memories] memory ##{memory.id} running")
      {:ok, machine}
    else
      {:error, reason} = err ->
        Logger.error("[memories] provisioning ##{memory.id} failed: #{inspect(reason)}")

        case current_machine(memory) do
          %Machine{} = m -> _ = transition_machine(m, :degraded)
          _ -> :ok
        end

        err

      other ->
        other
    end
  end

  @doc """
  Recreate the memory's container against the current runtime image
  while preserving its volume. Used to roll a new image onto an
  existing brain — chat history, agent memory, Postgres data, and
  the upstream gbrain OAuth pairing all live on the volume and
  survive intact.

  Mirrors `Harnesses.recreate_machine/1`. CAS-free because brain
  upgrades today are operator-triggered one-offs (mix task on the
  staging mothership); if we ever wire this into a fleet upgrade
  worker, add a `:upgrading` claim transition like the harness side.
  """
  @spec recreate_machine(Memory.t()) :: {:ok, Machine.t()} | {:error, term()}
  def recreate_machine(%Memory{} = memory) do
    adapter_kind = Machines.adapter_kind()
    plan = plan_for(memory)

    case current_machine(memory) do
      nil ->
        {:error, :no_machine}

      %Machine{status: status} when status not in [:running, :degraded, :stopped] ->
        {:error, {:bad_status, status}}

      %Machine{} = machine ->
        Logger.info("[memories] recreating ##{memory.id} on #{plan.docker.image}")

        spec = build_spec(memory, machine, plan, adapter_kind)

        with {:ok, machine} <- transition_machine(machine, :upgrading),
             {:ok, machine} <- Machines.recreate(machine, spec),
             {:ok, machine} <- transition_machine(machine, :running),
             :ok <- GBrain.Memories.Pairing.ensure_paired(memory) do
          Logger.info("[memories] memory ##{memory.id} recreated, running")
          {:ok, machine}
        else
          {:error, reason} = err ->
            Logger.error("[memories] recreating ##{memory.id} failed: #{inspect(reason)}")

            case current_machine(memory) do
              %Machine{} = m -> _ = transition_machine(m, :degraded)
              _ -> :ok
            end

            err
        end
    end
  end

  defp transition_machine(%Machine{} = machine, target) do
    machine
    |> Machine.transition_changeset(target)
    |> Repo.update()
  end

  defp ensure_machine_record(%Memory{machine_id: machine_id} = memory, _adapter_kind)
       when is_integer(machine_id) do
    {:ok, memory}
  end

  defp ensure_machine_record(%Memory{} = memory, adapter_kind) do
    with {:ok, machine} <-
           Machines.create(%{adapter: adapter_kind, status: :pending}),
         {:ok, memory} <-
           memory
           |> Memory.attach_machine_changeset(machine.id)
           |> Repo.update() do
      {:ok, memory}
    end
  end

  defp build_spec(%Memory{} = memory, %Machine{} = machine, plan, adapter_kind) do
    %{
      image: plan.docker.image,
      size: plan.fly.size,
      memory_mb: plan.fly.memory_mb,
      volume_gb: plan.fly.volume_gb,
      env: build_env(memory, public_url(adapter_kind, memory)),
      health_check_path: "/health",
      labels: build_labels(memory, machine)
    }
  end

  defp build_labels(%Memory{id: memory_id}, %Machine{id: machine_id}) do
    [
      {"app", "gbrain"},
      {"gbrain.memory_id", Integer.to_string(memory_id)},
      {"gbrain.machine_id", Integer.to_string(machine_id)}
    ]
  end

  defp public_url(:docker, %Memory{id: id}), do: "http://localhost:#{4300 + id}"

  defp public_url(:fly, %Memory{id: id}) do
    base = System.get_env("GBRAIN_PUBLIC_URL", "https://gbrain.io")
    "#{base}/brains/#{id}/mcp"
  end

  defp build_env(%Memory{} = memory, public_url) do
    {:ok, token} = GBrain.Inference.ensure_token({:memory, memory.id})

    base = inference_tenant_base_url()

    [
      {"PUBLIC_URL", public_url},
      # SDK clients pick these up natively (ANTHROPIC_BASE_URL +
      # ANTHROPIC_API_KEY for the @anthropic-ai SDK; OPENAI_BASE_URL +
      # OPENAI_API_KEY for the openai SDK and anything OpenAI-compatible).
      # The "key" is a per-brain mothership token (shaped like a provider
      # key so SDKs accept it); the inference proxy swaps it for the real
      # provider key on the way out. The real provider keys never reach
      # the brain VM — leaking them would let a tenant exfiltrate our
      # fleet-wide inference budget. The OpenAI proxy supports
      # `/v1/embeddings` only; chat completions are not proxied.
      {"ANTHROPIC_BASE_URL", "#{base}/inference/anthropic"},
      {"ANTHROPIC_API_KEY", token},
      {"OPENAI_BASE_URL", "#{base}/inference/openai"},
      {"OPENAI_API_KEY", token}
    ]
  end

  defp inference_tenant_base_url do
    case Application.get_env(:gbrain, :inference)[:tenant_base_url] do
      url when is_binary(url) and url != "" -> String.trim_trailing(url, "/")
      _ -> "http://host.docker.internal:4300"
    end
  end

  defp plan_for(%Memory{}) do
    case GBrain.Plans.get("brain-starter") do
      nil -> raise "brain-starter plan missing — add priv/plans/brain-starter/plan.md"
      plan -> plan
    end
  end

  # ── MCP — internal calls from the mothership ─────────────────────

  @doc """
  Call an MCP tool on a memory's upstream gbrain instance using the
  mothership-owned client_credentials.
  """
  @spec mcp_call(Memory.t(), String.t(), map()) :: {:ok, term()} | {:error, term()}
  def mcp_call(%Memory{} = memory, tool_name, arguments \\ %{}) do
    with {:ok, %Memory{} = paired_memory} <- fetch_paired_memory(memory),
         {:ok, %Machine{} = machine} <- paired_memory_machine(paired_memory),
         {:ok, access_token} <- mint_access_token(machine, paired_memory) do
      body = %{
        jsonrpc: "2.0",
        id: System.unique_integer([:positive]),
        method: "tools/call",
        params: %{name: tool_name, arguments: arguments}
      }

      headers = [
        {"authorization", "Bearer #{access_token}"},
        {"accept", "application/json, text/event-stream"}
      ]

      case Machines.http_post(machine, @brain_serve_port, "/mcp",
             json: body,
             headers: headers,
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

  @doc "List pages in a memory."
  @spec list_pages(Memory.t(), keyword()) :: {:ok, [map()]} | {:error, term()}
  def list_pages(%Memory{} = memory, opts \\ []) do
    memory |> mcp_call("list_pages", Map.new(opts)) |> decode_tool_result()
  end

  @doc """
  Hybrid search across a memory's pages — vector + keyword + backlink-
  boosted via upstream's `search` MCP tool. Returns a list of result maps;
  shape is whatever upstream returns (typically `slug`, `title`, `score`,
  `snippet`). Defensive: callers should handle missing fields.

  Use this for the "find a page by what it's about" surface; for
  exact-title or exact-slug navigation, prefer `list_pages/2` +
  client-side filtering.
  """
  @spec search(Memory.t(), String.t(), keyword()) :: {:ok, [map()]} | {:error, term()}
  def search(%Memory{} = memory, query, opts \\ []) when is_binary(query) do
    args = opts |> Map.new() |> Map.put(:query, query)
    memory |> mcp_call("search", args) |> decode_tool_result()
  end

  @doc """
  Incoming backlinks for a page — pages that link TO `slug`. Calls
  upstream's `get_backlinks` MCP tool; HTTP-accessible (not localOnly).
  Returns a list of maps; upstream typically returns `slug`, `title`,
  `excerpt` per backlink.
  """
  @spec get_backlinks(Memory.t(), String.t()) :: {:ok, [map()]} | {:error, term()}
  def get_backlinks(%Memory{} = memory, slug) when is_binary(slug) do
    memory |> mcp_call("get_backlinks", %{slug: slug}) |> decode_tool_result()
  end

  @doc """
  Write or update a page in the brain. Calls upstream's `put_page` MCP
  tool with the slug + full markdown content (frontmatter included if
  the caller provided one). HTTP-accessible (not localOnly). Used by
  the workspace's drag-and-drop upload to land manually-added content
  in the brain.

  The content is upstream's source of truth for the page body — it
  chunks, embeds, reconciles tags, and (when frontmatter declares them)
  extracts graph links + timeline entries. Don't pre-process here.
  """
  @spec put_page(Memory.t(), String.t(), String.t()) :: {:ok, term()} | {:error, term()}
  def put_page(%Memory{} = memory, slug, content) when is_binary(slug) and is_binary(content) do
    memory |> mcp_call("put_page", %{slug: slug, content: content}) |> decode_tool_result()
  end

  @doc """
  Read facts from the brain's internal `facts` table, bypassing the MCP
  `recall` tool's `visibility=world` filter (upstream gates remote
  callers to world-only as a prompt-injection defense; our mothership
  is the trusted writer and wants its own private facts visible).

  Goes direct to the brain's Postgres over `Machines.exec` + `psql`,
  formatted as one JSON object per row via `row_to_json`. Cheaper than
  a per-call MCP round trip for batch reads; tradeoff is a shell exec
  per query, so callers should batch and not paginate aggressively.

  ## Options

    * `:limit` — max rows (default 200, hard cap 1000)
    * `:entity_slug` — filter to facts about one entity
    * `:notability` — `:high | :medium | :low` filter
    * `:order` — `:newest` (default; valid_from desc) or `:notability` (high → low, then newest)
  """
  @spec list_facts(Memory.t(), keyword()) :: {:ok, [map()]} | {:error, term()}
  def list_facts(%Memory{} = memory, opts \\ []) do
    limit = opts |> Keyword.get(:limit, 200) |> min(1000) |> max(1)

    where_parts = ["expired_at IS NULL"]

    where_parts =
      case Keyword.get(opts, :entity_slug) do
        slug when is_binary(slug) and slug != "" ->
          [~s(entity_slug = #{psql_lit(slug)}) | where_parts]

        _ ->
          where_parts
      end

    where_parts =
      case Keyword.get(opts, :notability) do
        n when n in [:high, :medium, :low] ->
          [~s(notability = #{psql_lit(Atom.to_string(n))}) | where_parts]

        _ ->
          where_parts
      end

    where_parts =
      case Keyword.get(opts, :kind) do
        k when k in [:fact, :event, :commitment, :belief, :preference] ->
          [~s(kind = #{psql_lit(Atom.to_string(k))}) | where_parts]

        _ ->
          where_parts
      end

    order_clause =
      case Keyword.get(opts, :order, :newest) do
        :notability ->
          ~s(CASE notability WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, valid_from DESC)

        _ ->
          "valid_from DESC"
      end

    sql = """
    SELECT row_to_json(t) FROM (
      SELECT id, entity_slug, kind, notability, fact, valid_from,
             source, source_session, source_markdown_slug, confidence
      FROM facts
      WHERE #{Enum.join(where_parts, " AND ")}
      ORDER BY #{order_clause}
      LIMIT #{limit}
    ) t
    """

    case exec(memory, [
           "/usr/lib/postgresql/16/bin/psql",
           "-h",
           "127.0.0.1",
           "-U",
           "gbrain",
           "-d",
           "gbrain",
           "-tAc",
           sql
         ]) do
      {:ok, output} ->
        rows =
          output
          |> String.split("\n", trim: true)
          |> Enum.flat_map(fn line ->
            case Jason.decode(line) do
              {:ok, row} when is_map(row) -> [row]
              _ -> []
            end
          end)

        {:ok, rows}

      {:error, reason} ->
        {:error, reason}
    end
  end

  @doc """
  Roll-up of every distinct entity referenced by at least one fact in
  the brain, with a fact count + most-recent-fact lookup per entity.

  Uses the same direct-Postgres path as `list_facts/2`. Filter by
  `prefix` to scope to e.g. `"people-"` for a People index.
  """
  @spec list_entities(Memory.t(), keyword()) :: {:ok, [map()]} | {:error, term()}
  def list_entities(%Memory{} = memory, opts \\ []) do
    limit = opts |> Keyword.get(:limit, 200) |> min(1000) |> max(1)

    where_parts = ["expired_at IS NULL", "entity_slug IS NOT NULL"]

    where_parts =
      case Keyword.get(opts, :prefix) do
        p when is_binary(p) and p != "" ->
          [~s(entity_slug LIKE #{psql_lit(p <> "%")}) | where_parts]

        _ ->
          where_parts
      end

    # The lead-fact subquery embeds the most-notable-then-most-recent fact
    # for each entity inline. Lets the People + Entities index render in
    # one shellout instead of N+1. Notability ordering: high → medium → low,
    # then valid_from desc.
    sql = """
    SELECT row_to_json(t) FROM (
      SELECT
        e.entity_slug,
        e.fact_count,
        e.last_seen,
        (SELECT row_to_json(f) FROM (
          SELECT id, fact, notability, kind, valid_from, source
          FROM facts
          WHERE entity_slug = e.entity_slug AND expired_at IS NULL
          ORDER BY CASE notability
                     WHEN 'high' THEN 0
                     WHEN 'medium' THEN 1
                     ELSE 2
                   END,
                   valid_from DESC
          LIMIT 1
        ) f) AS lead_fact
      FROM (
        SELECT entity_slug,
               COUNT(*)::int AS fact_count,
               MAX(valid_from) AS last_seen
        FROM facts
        WHERE #{Enum.join(where_parts, " AND ")}
        GROUP BY entity_slug
      ) e
      ORDER BY e.fact_count DESC, e.last_seen DESC
      LIMIT #{limit}
    ) t
    """

    case exec(memory, [
           "/usr/lib/postgresql/16/bin/psql",
           "-h",
           "127.0.0.1",
           "-U",
           "gbrain",
           "-d",
           "gbrain",
           "-tAc",
           sql
         ]) do
      {:ok, output} ->
        rows =
          output
          |> String.split("\n", trim: true)
          |> Enum.flat_map(fn line ->
            case Jason.decode(line) do
              {:ok, row} when is_map(row) -> [row]
              _ -> []
            end
          end)

        {:ok, rows}

      {:error, reason} ->
        {:error, reason}
    end
  end

  # Escape a value for inline SQL substitution. We control the
  # call sites (no user input flows directly into list_facts/list_entities
  # today), but inline substitution is still hostile shape — escape
  # quotes properly. If we ever take a fact filter from a query
  # string, swap this for parameterized queries via a small DB-side
  # function.
  defp psql_lit(value) when is_binary(value) do
    escaped = String.replace(value, "'", "''")
    "'#{escaped}'"
  end

  # Normalize an MCP tool-call result into {:ok, payload} | {:error, …}.
  #
  # Upstream gbrain's MCP tools return one of:
  #
  #   1. `%{"content" => [%{"text" => "<json>"} | _], "isError" => true}`
  #      — the tool ran but reported a structured failure (embedding
  #      endpoint unreachable, page conflict, etc.). The decoded
  #      content carries `error` + `message` fields. Surface as
  #      {:error, {:tool_error, %{error, message}}} so LiveViews can
  #      flash an actually-useful message. Critical: the pre-fix code
  #      decoded the content unconditionally, returning the error
  #      envelope as {:ok, %{"error" => ...}} — every caller treated
  #      it as success and the upload UI silently flashed "Saved" on
  #      a no-op write. Watch for `isError` FIRST, then decode.
  #
  #   2. `%{"content" => [%{"text" => "<json>"} | _]}` (no isError) —
  #      the canonical success envelope. Decode the inner JSON.
  #
  #   3. Anything else — pass through. Some tools return a list or a
  #      bare map; callers that know what to do with it can match.
  defp decode_tool_result({:ok, %{"isError" => true, "content" => [%{"text" => json} | _]}}) do
    parsed =
      case Jason.decode(json) do
        {:ok, %{} = body} ->
          %{error: Map.get(body, "error"), message: Map.get(body, "message")}

        _ ->
          %{error: "unknown", message: json}
      end

    {:error, {:tool_error, parsed}}
  end

  defp decode_tool_result({:ok, %{"isError" => true} = body}),
    do: {:error, {:tool_error, %{error: Map.get(body, "error"), message: inspect(body)}}}

  defp decode_tool_result({:ok, %{"content" => [%{"text" => json} | _]}}),
    do: Jason.decode(json)

  defp decode_tool_result({:ok, list}) when is_list(list), do: {:ok, list}
  defp decode_tool_result({:ok, result}), do: {:ok, result}
  defp decode_tool_result({:error, _} = err), do: err

  @doc """
  Build a brain slug from an uploaded filename. Stamps the page into
  upstream's `inbox/` directory — upstream's resolver-failure sentinel
  for "I don't know what category this belongs to yet, an agent (or a
  maintenance skill) will sort it later." Strips the file extension,
  lowercases, replaces non-word characters with `-`, collapses runs of
  `-`, and trims edge `-`. Public for unit testing.

      "My Meeting Notes.md" -> "inbox/my-meeting-notes"
      "garry-tan-call.md"   -> "inbox/garry-tan-call"
      "URLs!! 2026.txt"     -> "inbox/urls-2026"
  """
  @spec slug_for_upload(String.t()) :: String.t()
  def slug_for_upload(filename) when is_binary(filename) do
    base =
      filename
      |> Path.basename()
      |> Path.rootname()
      |> String.downcase()
      |> String.replace(~r/[^a-z0-9]+/, "-")
      |> String.trim("-")

    "inbox/" <> if base == "", do: "untitled", else: base
  end

  @doc """
  Get the health row for a Memory's machine. Forwards to Machines.
  """
  @spec get_health(Machine.t()) :: GBrain.Machines.Health.t() | nil
  defdelegate get_health(machine), to: Machines

  @doc """
  Mothership-side L2 health probe — calls upstream gbrain's `/health`
  endpoint over the host-mapped port. Mirrors `Harnesses.app_health/2`
  hitting openclaw's `/healthz`. Network is the auth (Docker
  loopback in dev, Fly 6PN private in prod); auth'd MCP calls
  remain on the actual data plane (notes, search, …), not on
  liveness probes.

  The two-arg form takes a pre-loaded machine struct so the caller
  (HealthMonitor, on every tick) can avoid a redundant
  `current_machine` lookup. The single-arg form re-queries.
  """
  @spec app_health(Memory.t()) :: :ok | :degraded | :unreachable | :unknown
  def app_health(%Memory{} = memory), do: app_health(memory, current_machine(memory))

  @spec app_health(Memory.t(), Machine.t() | nil) ::
          :ok | :degraded | :unreachable | :unknown
  def app_health(%Memory{}, nil), do: :unknown
  def app_health(%Memory{}, %Machine{external_id: nil}), do: :unknown

  def app_health(%Memory{}, %Machine{} = machine) do
    machine
    |> Machines.http_get(@brain_serve_port, "/health", retry: false, receive_timeout: 5_000)
    |> classify_health_response()
  end

  @doc """
  Map a `Req.get/1` result against the upstream gbrain `/health`
  endpoint into our health vocabulary.

  Upstream returns `{"status":"ok","version":...,"engine":...}` when
  healthy. A 200 means the runtime is responding — we treat that as
  `:ok` regardless of body shape, but log a warning when the body
  doesn't match the canonical shape so we can see what's coming back.
  Reserve `:degraded` for explicit non-ok signals (e.g.,
  `{"status":"error"}`); use `:unreachable` for 5xx and transport
  errors. Public so the body-shape contract has a unit test
  (HTTP-stubbing infrastructure isn't worth setting up just for this
  one classifier).
  """
  @spec classify_health_response({:ok, Req.Response.t()} | {:error, term()}) ::
          :ok | :degraded | :unreachable
  def classify_health_response({:ok, %Req.Response{status: 200, body: %{"status" => "ok"}}}),
    do: :ok

  def classify_health_response({:ok, %Req.Response{status: 200, body: %{"status" => other}}})
      when other != "ok" do
    Logger.warning("memory health: 200 with status=#{inspect(other)} — treating as degraded")
    :degraded
  end

  def classify_health_response({:ok, %Req.Response{status: 200, body: body}}) do
    Logger.warning(
      "memory health: 200 but body shape unexpected — treating as ok. body=#{inspect(body)}"
    )

    :ok
  end

  def classify_health_response({:ok, %Req.Response{status: status}}) when status >= 500,
    do: :unreachable

  def classify_health_response({:ok, %Req.Response{status: status, body: body}}) do
    Logger.warning("memory health: status=#{status} body=#{inspect(body)} — treating as degraded")
    :degraded
  end

  def classify_health_response({:error, _}), do: :unreachable

  @doc "Fetch a single page by slug."
  @spec get_page(Memory.t(), String.t()) :: {:ok, map()} | {:error, term()}
  def get_page(%Memory{} = memory, slug) when is_binary(slug) do
    memory |> mcp_call("get_page", %{slug: slug}) |> decode_tool_result()
  end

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

  defp fetch_paired_memory(%Memory{internal_client_id: id} = memory)
       when is_binary(id) and id != "" do
    case current_machine(memory) do
      %Machine{} -> {:ok, memory}
      nil -> {:error, :no_machine}
    end
  end

  defp fetch_paired_memory(%Memory{} = memory) do
    case current_machine(memory) do
      %Machine{} -> {:error, :not_paired}
      nil -> {:error, :no_machine}
    end
  end

  # Resolve a paired memory to its current Machine. Used by the MCP +
  # token-exchange flows that have already validated `paired_memory`.
  defp paired_memory_machine(%Memory{} = memory) do
    case current_machine(memory) do
      nil -> {:error, :no_machine}
      %Machine{external_id: nil} -> {:error, :no_external_id}
      %Machine{} = machine -> {:ok, machine}
    end
  end

  # Internal-path access-token resolution. Routes through `TokenCache`
  # keyed by `{:internal, memory.id}` so batch operations (bulk ingest,
  # multi-tool agent loops) reuse one upstream token until it expires
  # instead of hammering gbrain's rate-limited `/token` endpoint on
  # every call.
  defp mint_access_token(%Machine{} = machine, %Memory{
         id: memory_id,
         internal_client_id: client_id,
         internal_client_secret_enc: client_secret
       }) do
    cache_key = {:internal, memory_id}

    case TokenCache.get(cache_key) do
      {:ok, token} ->
        {:ok, token}

      :miss ->
        case token_exchange(machine, client_id, client_secret) do
          {:ok, {token, expires_in}} ->
            TokenCache.put(cache_key, token, expires_in)
            {:ok, token}

          err ->
            err
        end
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
  Like `list_external_clients/1`, but returns active and revoked rows
  together. Used by the Connections page to render the audit-log
  section of revoked connections alongside the active list.
  """
  @spec list_all_external_clients(Memory.t()) :: [ExternalClient.t()]
  def list_all_external_clients(%Memory{id: memory_id}) do
    from(c in ExternalClient,
      where: c.memory_id == ^memory_id,
      order_by: [asc: c.name]
    )
    |> Repo.all()
  end

  @doc """
  Mint a new external-access token for `memory`, plus a matching OAuth
  client on the upstream gbrain instance.
  """
  @spec create_external_client(Memory.t(), String.t()) ::
          {:ok, String.t(), ExternalClient.t()} | {:error, term()}
  def create_external_client(%Memory{} = memory, name) when is_binary(name) and name != "" do
    with {:ok, %Memory{} = paired_memory} <- fetch_paired_memory(memory),
         {:ok, %Machine{} = machine} <- paired_memory_machine(paired_memory),
         {:ok, %{client_id: cid, client_secret: csec}} <-
           register_upstream_external_client(paired_memory, machine, name) do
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

  @spec find_external_client_by_token(Memory.t(), String.t()) :: ExternalClient.t() | nil
  def find_external_client_by_token(%Memory{id: memory_id}, raw_token)
      when is_binary(raw_token) do
    hash = :crypto.hash(:sha256, raw_token)

    from(c in ExternalClient,
      where:
        c.memory_id == ^memory_id and
          c.our_token_hash == ^hash and
          c.enabled == true and
          is_nil(c.revoked_at)
    )
    |> Repo.one()
    |> touch_last_used()
  end

  def find_external_client_by_token(_, _), do: nil

  # Bump `last_used_at` on successful auth — but only if it's been at
  # least @touch_throttle_seconds since the last bump. The workspace
  # "Connections" page only needs minute-grained recency to render
  # ("Last used 2m ago"); writing on every MCP frame would amplify
  # tool-call loops into hundreds of UPDATEs per agent action.
  @touch_throttle_seconds 60

  defp touch_last_used(nil), do: nil

  defp touch_last_used(%ExternalClient{} = client) do
    now = DateTime.utc_now()

    if should_touch?(client.last_used_at, now) do
      {:ok, updated} =
        client
        |> ExternalClient.touch_changeset(now)
        |> Repo.update()

      updated
    else
      client
    end
  end

  defp should_touch?(nil, _now), do: true

  defp should_touch?(%DateTime{} = previous, now) do
    DateTime.diff(now, previous, :second) >= @touch_throttle_seconds
  end

  @doc """
  Flip an external client's `enabled` flag. Disabled clients fail
  auth in `find_external_client_by_token/2`. Distinct from
  `revoke_external_client/1`, which is permanent — `enabled` is a
  user-controlled on/off switch (revoke is "this token leaked").
  """
  @spec set_external_client_enabled(ExternalClient.t(), boolean()) ::
          {:ok, ExternalClient.t()} | {:error, term()}
  def set_external_client_enabled(%ExternalClient{} = client, enabled)
      when is_boolean(enabled) do
    result =
      client
      |> ExternalClient.enabled_changeset(enabled)
      |> Repo.update()

    # On disable, drop the cached upstream access token so a new
    # request can't slip through on a still-valid cache entry while
    # the auth check (which filters on `enabled`) is what's actually
    # gating new traffic. Belt-and-suspenders — the auth filter alone
    # is sufficient, but a stale cache entry has no business living on.
    if not enabled, do: TokenCache.invalidate(client.id)

    result
  end

  @doc "Revoke an external client. Idempotent."
  @spec revoke_external_client(ExternalClient.t()) :: {:ok, ExternalClient.t()} | {:error, term()}
  def revoke_external_client(%ExternalClient{} = client) do
    result =
      client
      |> ExternalClient.revoke_changeset(DateTime.utc_now())
      |> Repo.update()

    # Drop the cached upstream access token so a revocation takes
    # effect immediately, not when the cached token expires.
    TokenCache.invalidate(client.id)

    result
  end

  @spec exchange_external_for_access_token(ExternalClient.t()) ::
          {:ok, %{machine: Machine.t(), access_token: String.t()}}
          | {:error, term()}
  def exchange_external_for_access_token(%ExternalClient{memory_id: memory_id} = client) do
    with %Memory{} = memory <- get(memory_id),
         {:ok, %Machine{} = machine} <- paired_memory_machine(memory),
         {:ok, access_token} <- access_token_for(client, machine) do
      {:ok, %{machine: machine, access_token: access_token}}
    else
      nil -> {:error, :memory_missing}
      err -> err
    end
  end

  # Per-frame token resolution: hit the TokenCache first. On miss
  # (no entry, or near-expired), do the OAuth round-trip and cache
  # the result so subsequent frames in the same agent loop reuse it.
  defp access_token_for(%ExternalClient{id: cid} = client, %Machine{} = machine) do
    case TokenCache.get(cid) do
      {:ok, token} ->
        {:ok, token}

      :miss ->
        case token_exchange(
               machine,
               client.upstream_client_id,
               client.upstream_client_secret_enc
             ) do
          {:ok, {token, expires_in}} ->
            TokenCache.put(cid, token, expires_in)
            {:ok, token}

          err ->
            err
        end
    end
  end

  defp register_upstream_external_client(%Memory{} = memory, %Machine{} = machine, _name) do
    with {:ok, _access_token} <- mint_access_token(machine, memory) do
      {:ok,
       %{
         client_id: memory.internal_client_id,
         client_secret: memory.internal_client_secret_enc
       }}
    end
  end

  # Returns `{:ok, {token, expires_in_seconds}}` so the caller can
  # cache with the upstream-declared TTL. Fall back to one hour if
  # upstream doesn't return `expires_in` (legacy gbrain versions);
  # the cache's safety margin keeps us conservative.
  defp token_exchange(%Machine{} = machine, client_id, client_secret) do
    case Machines.http_post(machine, @brain_serve_port, "/token",
           form: [
             grant_type: "client_credentials",
             client_id: client_id,
             client_secret: client_secret,
             scope: "read write"
           ],
           receive_timeout: 5_000
         ) do
      {:ok, %Req.Response{status: 200, body: %{"access_token" => token} = body}} ->
        expires_in =
          case Map.get(body, "expires_in") do
            n when is_integer(n) and n > 0 -> n
            _ -> 3600
          end

        {:ok, {token, expires_in}}

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:token_exchange_failed, status, body}}

      {:error, reason} ->
        {:error, {:token_exchange_request, reason}}
    end
  end
end
