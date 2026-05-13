defmodule GBrain.Infra.Adapters.Fly do
  @moduledoc """
  Fly Machines API adapter — **one shared Fly app per target**.

  Every tenant's compute lives on a single app named
  `gbrain-machines-<target>`. Tenant separation is enforced at the
  application layer (the mothership routes per machine_id), not at
  the Fly app layer.

  ## Network posture for the shared tenant app

    * **Default 6PN.** The shared app uses the org's default 6PN, so
      mothership → tenant traffic flows over `<machine>.flycast` /
      `<app>.flycast` from any same-org app.
    * **No public IPs.** We only allocate a Flycast IP
      (`type: "private_v6"`); we never call `/apps/<app>/ips` with
      `v4` or `v6`. After `ensure_app/0` we audit the app's IPs and
      abort if anything public has snuck in.
    * **Outbound internet stays open.** Machines retain NAT64 egress
      to the public internet via Fly's edge.

  ## Safety against control-plane self-destruction

  Every URL the adapter constructs routes through
  `GBrain.Infra.Adapters.Fly.Safety` — the single point of truth for
  app-name + machine-name construction and validation. Five
  independent layers protect the control plane and peer targets from
  accidental destruction (allowlist regex, blocklist, cross-target
  rejection, pre-flight verification, plus structural construction).

  ## Configuration (`config :gbrain, :fly`)

    * `:api_token` — Fly API token (org-scoped is fine; the safety
      layer is what stops it from touching the control plane)
    * `:org_slug` — Fly org slug to create new tenant apps in
    * `:region` — default region for new apps + machines

  Per-tenant compute specs (image, machine size, RAM, volume size)
  come from the application's plan, not from this config.

  The deploy target (`staging`/`production`) is read from
  `Application.get_env(:gbrain, :target)`, set by `runtime.exs` from
  `GBRAIN_TARGET`. The app name embeds the target so a staging
  mothership can never structurally name a production app.
  """

  @behaviour GBrain.Infra.MachineAdapter

  alias GBrain.Infra.Adapters.Fly.Safety

  require Logger

  @api_base "https://api.machines.dev/v1"

  # Port the openclaw gateway listens on inside the runtime image.
  @gateway_port 18_789

  # Port the openclaw-to-gbrain-host plugin's notes HTTP server binds
  # on inside the runtime image. Must match Adapters.Docker.@notes_port.
  @notes_port 18_790

  # ── App lifecycle ─────────────────────────────────────────────────

  @impl true
  def ensure_app do
    app_name = Safety.app_name!()
    network = app_name
    org = org_slug!()

    body = %{
      "app_name" => app_name,
      "org_slug" => org,
      "network" => network
    }

    Logger.info("[fly] ensure_app app=#{app_name} org=#{org}")

    with {:ok, _} <- create_or_existing_app(app_name, body),
         :ok <- assert_app_org_and_network!(app_name, org),
         :ok <- ensure_flycast_ip(app_name),
         :ok <- assert_no_public_ips!(app_name) do
      :ok
    end
  end

  defp create_or_existing_app(app_name, body) do
    _ = Safety.assert_safe!(app_name)

    case post("/apps", body) do
      {:ok, _} = ok -> ok
      # 422 "name has already been taken" — by us — is benign for an
      # idempotent flow.
      {:error, %{status: 422}} -> {:ok, :existing}
      {:error, _} = err -> err
    end
  end

  # After create, verify Fly placed the app where we asked.
  defp assert_app_org_and_network!(app_name, expected_org) do
    _ = Safety.assert_safe!(app_name)

    case get("/apps/#{app_name}") do
      {:ok, app} ->
        _ = Safety.assert_safe!(app["name"] || app_name)
        actual_org = get_in(app, ["organization", "slug"]) || app["organization_slug"]
        actual_network = app["network"]

        cond do
          is_binary(actual_org) and actual_org != expected_org ->
            raise """
            REFUSING to provision: app #{app_name} landed in org
            #{inspect(actual_org)} but config :org_slug is
            #{inspect(expected_org)}. Aborting before any workload
            attaches.
            """

          is_binary(actual_network) and actual_network != app_name ->
            raise """
            REFUSING to provision: app #{app_name} is on network
            #{inspect(actual_network)}, expected its own network
            #{inspect(app_name)}.
            """

          true ->
            :ok
        end

      {:error, reason} ->
        raise "Fly: could not GET /apps/#{app_name} for post-create audit: #{inspect(reason)}"
    end
  end

  # ── Volumes ───────────────────────────────────────────────────────

  @impl true
  def create_volume(name, opts \\ []) do
    app = require_app!(opts)

    body = %{
      "name" => volume_name(name),
      "region" => opts[:region] || config(:region, "ord"),
      "size_gb" =>
        opts[:size_gb] || raise("Fly adapter: :size_gb opt is required (plan.fly.volume_gb)")
    }

    case post("/apps/#{app}/volumes", body) do
      {:ok, %{"id" => id}} -> {:ok, %{id: id}}
      {:error, _} = err -> err
    end
  end

  @impl true
  def destroy_volume(volume_id, opts \\ []) when is_binary(volume_id) do
    app = require_app!(opts)

    case delete("/apps/#{app}/volumes/#{volume_id}") do
      {:ok, _} -> :ok
      {:error, %{status: 404}} -> :ok
      {:error, _} = err -> err
    end
  end

  # ── Machines ──────────────────────────────────────────────────────

  @impl true
  def create_machine(name, opts \\ []) do
    app = require_app!(opts)
    body = build_create_machine_body(name, opts)

    case post("/apps/#{app}/machines", body) do
      {:ok, %{"id" => id, "private_ip" => ip}} when is_binary(ip) and ip != "" ->
        # Direct 6PN private IPv6 — no flycast proxy, no DNS hop, no
        # per-call routing header. Mothership talks straight to this
        # machine's stable private address. Flycast was the wrong
        # abstraction here: the proxy is for load-balancing across
        # multiple machines, and we have exactly one machine per
        # tenant. See `docs/architecture.md` if/when we need TLS on
        # this wire as defense-in-depth.
        {:ok, %{id: id, endpoint: %{host: ip, port: @gateway_port}}}

      {:ok, %{"id" => id}} ->
        # No private_ip in the response — shouldn't happen on the
        # current Fly Machines API but raise loudly so we notice if
        # the contract changes. Falling back to a flycast URL would
        # silently break tenant routing.
        raise "Fly create_machine response missing private_ip for machine #{id}"

      {:error, _} = err ->
        err
    end
  end

  @doc false
  def build_create_machine_body(name, opts) do
    image = opts[:image] || raise "Fly adapter: :image opt is required (set in plan frontmatter)"
    size = opts[:size] || raise "Fly adapter: :size opt is required (set in plan.fly.size)"
    memory_mb = opts[:memory_mb] || raise "Fly adapter: :memory_mb opt is required"
    env = opts[:env] || []
    volume_id = opts[:volume_id]
    region = opts[:region] || config(:region, "ord")

    gateway_service =
      %{
        "ports" => [%{"port" => @gateway_port}],
        "protocol" => "tcp",
        "internal_port" => @gateway_port
      }
      |> maybe_add_checks(opts[:health_check_path])

    config_block = %{
      "image" => image,
      "env" => env_to_map(env),
      "services" => [
        gateway_service,
        %{
          "ports" => [%{"port" => @notes_port}],
          "protocol" => "tcp",
          "internal_port" => @notes_port
        }
      ],
      "guest" => Map.merge(parse_fly_size!(size), %{"memory_mb" => memory_mb})
    }

    config_block =
      if volume_id do
        Map.put(config_block, "mounts", [%{"volume" => volume_id, "path" => "/data"}])
      else
        config_block
      end

    %{
      "name" => name,
      "region" => region,
      "config" => config_block
    }
  end

  @impl true
  def start_machine(machine_id, opts \\ []) do
    app = require_app!(opts)
    simple_action_post("/apps/#{app}/machines/#{machine_id}/start")
  end

  @impl true
  def stop_machine(machine_id, opts \\ []) do
    app = require_app!(opts)
    simple_action_post("/apps/#{app}/machines/#{machine_id}/stop")
  end

  @impl true
  def restart_machine(machine_id, opts \\ []) do
    app = require_app!(opts)
    simple_action_post("/apps/#{app}/machines/#{machine_id}/restart")
  end

  @impl true
  def destroy_machine(machine_id, opts \\ []) do
    app = require_app!(opts)
    _ = Safety.assert_safe!(app)

    Logger.warning("[fly] destroy_machine app=#{app} machine=#{machine_id}")

    case get("/apps/#{app}/machines/#{machine_id}") do
      {:ok, _machine} ->
        case delete("/apps/#{app}/machines/#{machine_id}?force=true") do
          {:ok, _} -> :ok
          {:error, %{status: 404}} -> :ok
          {:error, _} = err -> err
        end

      {:error, %{status: 404}} ->
        :ok

      {:error, _} = err ->
        err
    end
  end

  @impl true
  def get_status(machine_id, opts \\ []) do
    app = require_app!(opts)

    case get("/apps/#{app}/machines/#{machine_id}") do
      {:ok, %{"state" => state}} ->
        {:ok, parse_state(state)}

      {:error, %{status: 404}} ->
        {:ok, :missing}

      {:error, _} = err ->
        err
    end
  end

  @impl true
  def endpoint_for(name, opts \\ []) do
    app = require_app!(opts)
    {:ok, %{host: "#{name}.#{app}.flycast", port: @gateway_port}}
  end

  @impl true
  def notes_endpoint_for(name, opts \\ []) do
    app = require_app!(opts)
    {:ok, %{host: "#{name}.#{app}.flycast", port: @notes_port}}
  end

  @impl true
  def machine_health(machine_id, opts \\ []) do
    app = require_app!(opts)

    case get("/apps/#{app}/machines/#{machine_id}") do
      {:ok, body} when is_map(body) ->
        {:ok, parse_machine_health(body)}

      {:error, %{status: 404}} ->
        {:ok, :unknown}

      {:error, _} = err ->
        err
    end
  end

  @doc """
  Map a Fly Machines API response to an L1 health verdict. Public so
  tests can drive it with captured payloads without stubbing HTTP.
  """
  @spec parse_machine_health(map()) :: GBrain.Infra.MachineAdapter.machine_health_status()
  def parse_machine_health(%{"checks" => checks}) when is_list(checks) and checks != [] do
    statuses = Enum.map(checks, &Map.get(&1, "status", "unknown"))

    cond do
      Enum.any?(statuses, &(&1 == "critical")) -> :unhealthy
      Enum.any?(statuses, &(&1 == "warning")) -> :unhealthy
      Enum.any?(statuses, &(&1 == "starting")) -> :starting
      Enum.all?(statuses, &(&1 == "passing")) -> :healthy
      true -> :unknown
    end
  end

  def parse_machine_health(_), do: :unknown

  @impl true
  def inspect_machine(machine_id, opts \\ []) do
    app = require_app!(opts)

    case get("/apps/#{app}/machines/#{machine_id}") do
      {:ok, body} when is_map(body) ->
        {:ok, snapshot_from_machine(body)}

      {:error, %{status: 404}} ->
        {:ok, %{state: :missing, restart_count: 0, events: [], image_ref: nil}}

      {:error, _} = err ->
        err
    end
  end

  @doc """
  Normalize a Fly Machines API response into the adapter-neutral
  snapshot the classifier consumes. Public so tests can drive it
  with captured payloads without stubbing the HTTP layer.
  """
  @spec snapshot_from_machine(map()) :: GBrain.Infra.MachineAdapter.machine_snapshot()
  def snapshot_from_machine(body) do
    events =
      body
      |> Map.get("events", [])
      |> List.wrap()
      |> Enum.map(&parse_event/1)
      |> Enum.reject(&is_nil/1)

    state = parse_state(Map.get(body, "state", ""))
    image_ref = get_in(body, ["config", "image"]) || Map.get(body, "image_ref")

    %{
      state: state,
      restart_count: count_restarts(events),
      events: events,
      image_ref: image_ref,
      exit_code: latest_exit_code(events),
      oom_killed: any_oom?(events)
    }
  end

  defp parse_event(%{"timestamp" => ts} = event) when is_integer(ts) do
    case DateTime.from_unix(ts, :millisecond) do
      {:ok, dt} ->
        %{
          type: to_string(event["type"] || ""),
          status: to_string(event["status"] || ""),
          timestamp: dt,
          exit_code: get_in(event, ["request", "exit_event", "exit_code"]),
          oom_killed: get_in(event, ["request", "exit_event", "oom_killed"]) || false
        }

      _ ->
        nil
    end
  end

  defp parse_event(_), do: nil

  defp count_restarts(events) do
    sorted = Enum.sort_by(events, & &1.timestamp, {:desc, DateTime})
    {restarts, _} = count_until_launch(sorted, 0)
    restarts
  end

  defp count_until_launch([], n), do: {n, :no_launch_in_window}
  defp count_until_launch([%{type: "launch"} | _], n), do: {n, :found_launch}
  defp count_until_launch([%{type: "exit"} | rest], n), do: count_until_launch(rest, n + 1)
  defp count_until_launch([_ | rest], n), do: count_until_launch(rest, n)

  defp latest_exit_code(events) do
    events
    |> Enum.find(&(&1.type == "exit"))
    |> case do
      %{exit_code: code} -> code
      _ -> nil
    end
  end

  defp any_oom?(events), do: Enum.any?(events, & &1.oom_killed)

  @impl true
  def exec(machine_id, cmd, opts \\ []) when is_list(cmd) do
    app = require_app!(opts)
    body = %{"command" => wrap_exec_as_gbrain(cmd)}

    case post("/apps/#{app}/machines/#{machine_id}/exec", body) do
      {:ok, %{"stdout" => stdout, "stderr" => stderr, "exit_code" => 0}} ->
        {:ok, [stdout, stderr] |> Enum.reject(&(&1 in [nil, ""])) |> Enum.join("")}

      {:ok, %{"stdout" => stdout, "stderr" => stderr, "exit_code" => code}} ->
        {:error, "exit #{code}: #{stderr || stdout}"}

      {:ok, body} ->
        {:error, "unexpected exec response: #{inspect(body)}"}

      {:error, _} = err ->
        err
    end
  end

  # ── Read-only helpers ───────────────────────────────────────────

  @doc """
  List every app in the configured Fly org. Used by the drift janitor.
  """
  @impl true
  @spec list_org_apps() :: {:ok, [map()]} | {:error, term()}
  def list_org_apps do
    org = org_slug!()

    case get("/apps?org_slug=#{org}") do
      {:ok, %{"apps" => apps}} when is_list(apps) -> {:ok, apps}
      {:ok, apps} when is_list(apps) -> {:ok, apps}
      {:ok, body} -> {:error, {:unexpected_apps_shape, body}}
      {:error, _} = err -> err
    end
  end

  @impl true
  @spec per_call_opts() :: keyword()
  def per_call_opts, do: [app_name: Safety.app_name!()]

  @doc """
  Wrap an exec command in `runuser -u gbrain -- env HOME=/data` so
  it runs with the same uid as the supervised workload AND with
  HOME pointing at the persistent volume.
  """
  @spec wrap_exec_as_gbrain([String.t()]) :: [String.t()]
  def wrap_exec_as_gbrain(cmd) when is_list(cmd) do
    ["runuser", "-u", "gbrain", "--", "env", "HOME=/data"] ++ cmd
  end

  @doc """
  Drift classifier for the Fly fleet. Compares live machines on the
  shared tenant app to the mothership's known machine ids and
  returns per-bucket diffs.
  """
  @impl true
  @spec audit_drift([integer()]) ::
          {:ok, :not_applicable | GBrain.Infra.MachineAdapter.drift()} | {:error, term()}
  def audit_drift(known_machine_ids) when is_list(known_machine_ids) do
    case list_org_apps() do
      {:ok, []} ->
        {:ok, :not_applicable}

      {:ok, apps} ->
        live_names = for app <- apps, name = app["name"], is_binary(name), do: name
        {:ok, classify_drift(live_names, known_machine_ids)}

      {:error, _} = err ->
        err
    end
  end

  @doc """
  Pure classifier — given the live app names in the org and the
  mothership's known machine ids, bucket every name into orphan /
  missing / unknown.

  In the unified-machines design the only Fly app a mothership
  manages is its own `gbrain-machines-<target>` shared app. Per-machine
  drift (live machines that don't match any known id) is a distinct
  concern handled inside that app — this classifier sticks to the
  app-level view that `list_org_apps/0` exposes.
  """
  @spec classify_drift([String.t()], [integer()]) :: GBrain.Infra.MachineAdapter.drift()
  def classify_drift(live_names, _known_machine_ids) do
    target = Safety.current_target!()
    mothership = "gbrain-#{target}"
    shared_app = "gbrain-machines-#{target}"
    allowlist = Application.get_env(:gbrain, :fly, []) |> Keyword.get(:allowlisted_apps, [])

    unknown =
      Enum.reject(live_names, fn name ->
        name == mothership or
          name == shared_app or
          name in allowlist
      end)

    %{orphans: [], missing: [], unknown: unknown}
  end

  # ── Naming helpers ──────────────────────────────────────────────

  @spec volume_name(String.t()) :: String.t()
  def volume_name(name), do: "gbrain_" <> String.replace(name, "-", "_")

  @spec parse_fly_size!(String.t()) :: %{String.t() => String.t() | integer()}
  def parse_fly_size!(size) when is_binary(size) do
    case Regex.run(~r/^(shared|performance)-cpu-(\d+)x$/, size) do
      [_, kind, cpus] ->
        %{"cpu_kind" => kind, "cpus" => String.to_integer(cpus)}

      _ ->
        raise """
        Fly adapter: invalid plan.fly.size #{inspect(size)}.
        Expected `<shared|performance>-cpu-<N>x` (e.g. shared-cpu-2x).
        """
    end
  end

  # ── Internals ───────────────────────────────────────────────────

  defp require_app!(opts) do
    case Keyword.fetch(opts, :app_name) do
      {:ok, name} ->
        Safety.assert_safe!(name)

      :error ->
        raise """
        Fly adapter call missing :app_name opt.
        Callers must pass `app_name: GBrain.Infra.Adapters.Fly.Safety.app_name!()`.
        """
    end
  end

  defp ensure_flycast_ip(app_name) do
    _ = Safety.assert_safe!(app_name)

    case GBrain.Infra.Adapters.Fly.GraphQL.allocate_flycast_ip(app_name) do
      {:ok, _addr} -> :ok
      {:error, _} = err -> err
    end
  end

  defp assert_no_public_ips!(app_name) do
    _ = Safety.assert_safe!(app_name)

    case GBrain.Infra.Adapters.Fly.GraphQL.list_ip_addresses(app_name) do
      {:ok, ips} ->
        check_ips!(app_name, ips)

      {:error, reason} ->
        raise "Fly: could not audit IPs on #{app_name}: #{inspect(reason)}"
    end
  end

  defp check_ips!(app_name, ips) do
    public =
      Enum.reject(ips, fn ip ->
        type = ip[:type] || ip["type"]
        type in ["private_v6", "private_v4"]
      end)

    if public == [] do
      :ok
    else
      types = Enum.map(public, &(&1[:type] || &1["type"])) |> Enum.uniq()

      raise """
      REFUSING to provision: app #{app_name} has non-private IPs.
      Found types: #{inspect(types)}.
      """
    end
  end

  defp parse_state("started"), do: :started
  defp parse_state("starting"), do: :started
  defp parse_state("stopped"), do: :stopped
  defp parse_state("destroyed"), do: :missing
  defp parse_state("destroying"), do: :missing
  defp parse_state(_), do: :failed

  defp maybe_add_checks(service, nil), do: service
  defp maybe_add_checks(service, ""), do: service

  defp maybe_add_checks(service, path) when is_binary(path) do
    Map.put(service, "checks", [
      %{
        "type" => "http",
        "method" => "GET",
        "path" => path,
        "interval" => "15s",
        "timeout" => "3s",
        "grace_period" => "30s"
      }
    ])
  end

  defp env_to_map(env) when is_list(env) do
    Enum.into(env, %{}, fn
      {k, v} -> {to_string(k), to_string(v)}
      [k, v] -> {to_string(k), to_string(v)}
    end)
  end

  defp simple_action_post(path) do
    case post(path, %{}) do
      {:ok, _} -> :ok
      {:error, %{status: 404}} -> {:error, :missing}
      {:error, _} = err -> err
    end
  end

  defp post(path, body) do
    Req.post("#{@api_base}#{path}", json: body, headers: headers())
    |> handle()
  end

  defp delete(path) do
    Req.delete("#{@api_base}#{path}", headers: headers())
    |> handle()
  end

  defp get(path) do
    Req.get("#{@api_base}#{path}", headers: headers())
    |> handle()
  end

  defp handle({:ok, %{status: status, body: body}}) when status in 200..299 do
    {:ok, body}
  end

  defp handle({:ok, %{status: status, body: body}}) do
    {:error, %{status: status, body: body}}
  end

  defp handle({:error, reason}), do: {:error, reason}

  defp headers do
    [
      {"authorization", "Bearer #{api_token!()}"},
      {"content-type", "application/json"}
    ]
  end

  defp api_token! do
    config(:api_token) || raise "Fly adapter: :api_token config required (FLY_API_TOKEN)"
  end

  defp org_slug! do
    config(:org_slug) || raise "Fly adapter: :org_slug config required (FLY_ORG)"
  end

  defp config(key, default \\ nil) do
    Application.get_env(:gbrain, :fly, []) |> Keyword.get(key, default)
  end
end
