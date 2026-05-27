defmodule GBrain.Infra.Adapters.Fly do
  @moduledoc """
  Fly Machines API adapter — **one Fly app per machine**.

  Every tenant machine lives in its own Fly app named
  `gbrain-app-<machine_id>`, with a single machine named
  `gbrain-machine-<machine_id>`. The app's only purpose is to scope
  the compute and give it its own flycast IP — no shared network
  surface, no per-instance routing header.

  ## Network posture

    * **Default 6PN.** Each app uses the org's default 6PN, so
      mothership → tenant traffic flows over `<app>.flycast` from
      any same-org app.
    * **No public IPs.** We only allocate a Flycast IP
      (`type: "private_v6"`); we never call `/apps/<app>/ips` with
      `v4` or `v6`. After app create we audit the app's IPs and abort
      if anything public has snuck in.
    * **Outbound internet stays open.** Machines retain NAT64 egress
      to the public internet via Fly's edge.

  ## Safety

  Every URL the adapter constructs routes through
  `GBrain.Infra.Adapters.Fly.Safety` — the single point of truth for
  app-name + machine-name construction and validation. Org scoping
  is the load-bearing isolation between staging and production
  (separate Fly orgs, separate API tokens).

  ## Configuration (`config :gbrain, :fly`)

    * `:api_token` — Fly API token (org-scoped is fine; the safety
      layer is what stops it from touching the control plane)
    * `:org_slug` — Fly org slug to create new tenant apps in
    * `:region` — default region for new apps + machines

  Per-tenant compute specs (image, machine size, RAM, volume size)
  come from the application's plan, not from this config.
  """

  @behaviour GBrain.Infra.MachineAdapter

  alias GBrain.Infra.Adapters.Fly.Safety
  alias GBrain.Infra.KernelPosture

  require Logger

  @api_base "https://api.machines.dev/v1"

  # Port the openclaw gateway listens on inside the runtime image.
  @gateway_port 18_789

  # Default daily-snapshot retention window for tenant volumes,
  # in days. The customer-visible /data/{platform,tenant} layout
  # lives on a single Fly volume per tenant; this is our in-platform
  # recovery floor — "we lost the last 7 days, not everything." See
  # docs/runbooks/tenant-volume-snapshots.md. Overridable per-call
  # via `opts[:snapshot_retention]`; the fleet-wide enabler task
  # (`Fleet.Snapshots`) passes this constant explicitly.
  @default_snapshot_retention_days 7

  # Port the openclaw-to-gbrain-host plugin's notes HTTP server binds
  # on inside the runtime image. Must match Adapters.Docker.@notes_port.
  @notes_port 18_790

  # ── App lifecycle (per-tenant) ───────────────────────────────────

  # Ensure a specific tenant app exists, with its own 6PN network and
  # flycast IP. Called from `create_machine/2` so provisioning a
  # machine on a fresh app is atomic. Idempotent — a re-provision of
  # the same machine_id reuses its app.
  #
  # Memoized per-process via the process dictionary so a single
  # provision (`create_volume` → `create_machine`) that bootstraps a
  # fresh app pays the 4-call bootstrap exactly once, not twice. The
  # cache is scoped to the calling process (typically an Oban worker)
  # so two concurrent provisions of different apps don't collide.
  defp ensure_app(app_name) do
    case Process.get({__MODULE__, :ensure_app, app_name}) do
      :ok ->
        :ok

      _ ->
        case do_ensure_app(app_name) do
          :ok ->
            Process.put({__MODULE__, :ensure_app, app_name}, :ok)
            :ok

          err ->
            err
        end
    end
  end

  defp do_ensure_app(app_name) do
    network = app_name
    org = org_slug!()

    body = %{
      "app_name" => app_name,
      "org_slug" => org,
      "network" => network
    }

    Logger.info("[fly] ensure_app app=#{app_name} org=#{org}")

    with {:ok, _} <- create_or_existing_app(app_name, body),
         :ok <- assert_app_org_and_network(app_name, org),
         :ok <- ensure_flycast_ip(app_name),
         :ok <- assert_no_public_ips(app_name) do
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

  # After create, verify Fly placed the app where we asked. Returns
  # `{:error, …}` (not raises) so the `with` chain in `do_ensure_app`
  # can surface the failure to the lifecycle layer for clean status
  # transition + recovery, instead of a bare process exit.
  defp assert_app_org_and_network(app_name, expected_org) do
    _ = Safety.assert_safe!(app_name)

    case get("/apps/#{app_name}") do
      {:ok, app} ->
        _ = Safety.assert_safe!(app["name"] || app_name)
        actual_org = get_in(app, ["organization", "slug"]) || app["organization_slug"]
        actual_network = app["network"]

        cond do
          is_binary(actual_org) and actual_org != expected_org ->
            {:error, {:wrong_org, %{app: app_name, actual: actual_org, expected: expected_org}}}

          is_binary(actual_network) and actual_network != app_name ->
            {:error,
             {:wrong_network, %{app: app_name, actual: actual_network, expected: app_name}}}

          true ->
            :ok
        end

      {:error, reason} ->
        {:error, {:app_audit_failed, %{app: app_name, reason: reason}}}
    end
  end

  # ── Volumes ───────────────────────────────────────────────────────

  @impl true
  @spec default_snapshot_retention_days() :: pos_integer()
  def default_snapshot_retention_days, do: @default_snapshot_retention_days

  @impl true
  def create_volume(name, opts \\ []) do
    app = require_app!(opts)

    retention = Keyword.get(opts, :snapshot_retention, @default_snapshot_retention_days)

    body = %{
      "name" => volume_name(name),
      "region" => opts[:region] || config(:region, "ord"),
      "size_gb" =>
        opts[:size_gb] || raise("Fly adapter: :size_gb opt is required (plan.fly.volume_gb)"),
      # Daily snapshots are our recovery floor — the platform takes
      # one per day and keeps `snapshot_retention` days of history.
      # Set at create-time so new tenants are protected by default;
      # the fleet-wide enabler task back-fills existing volumes via
      # `update_volume/2`.
      "snapshot_retention" => retention
    }

    with :ok <- ensure_app(app),
         {:ok, %{"id" => id}} <- post("/apps/#{app}/volumes", body) do
      {:ok, %{id: id}}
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

  @doc """
  Read a volume's current state from Fly. Used by `update_volume/2`
  to skip the PUT when the retention is already what we want
  (the fleet enabler runs this op repeatedly across operator
  cycles, so idempotency matters).
  """
  @spec get_volume(String.t(), opts :: keyword()) :: {:ok, map()} | {:error, term()}
  def get_volume(volume_id, opts) when is_binary(volume_id) and is_list(opts) do
    app = require_app!(opts)
    get("/apps/#{app}/volumes/#{volume_id}")
  end

  @impl true
  def update_volume(volume_id, opts \\ []) when is_binary(volume_id) do
    app = require_app!(opts)
    desired = Keyword.get(opts, :snapshot_retention, @default_snapshot_retention_days)

    case get_volume(volume_id, opts) do
      {:ok, %{"snapshot_retention" => ^desired}} ->
        # Already at the desired retention. No-op — return the same
        # shape the PUT path would so callers can collapse both
        # branches into a single "current state" handler.
        {:ok, %{id: volume_id, retention_days: desired}}

      {:ok, _} ->
        body = %{"snapshot_retention" => desired}

        case put("/apps/#{app}/volumes/#{volume_id}", body) do
          {:ok, %{"snapshot_retention" => actual}} ->
            {:ok, %{id: volume_id, retention_days: actual}}

          {:ok, _} ->
            # Fly returned 200 without echoing the field back —
            # accept it on the assumption that the PUT took effect.
            # Next operator cycle re-checks via `get_volume/2`.
            {:ok, %{id: volume_id, retention_days: desired}}

          {:error, _} = err ->
            err
        end

      {:error, _} = err ->
        err
    end
  end

  # ── Machines ──────────────────────────────────────────────────────

  @impl true
  def create_machine(name, opts \\ []) do
    app = require_app!(opts)
    body = build_create_machine_body(name, opts)

    with :ok <- ensure_app(app),
         {:ok, %{"id" => id} = resp_body} <- post("/apps/#{app}/machines", body) do
      # `<app>.flycast` resolves to the one machine in this app —
      # one-app-per-machine means no per-instance routing header.
      #
      # We grab the resolved image digest from Fly's response and
      # surface it as `:image_ref` so the Machines facade can stamp
      # the row with the content-addressed identity (not just the
      # mutable `:latest` tag we asked Fly to pull). Same shape Fly
      # returns on GET — see `snapshot_from_machine/1`.
      {:ok,
       %{
         id: id,
         endpoint: %{host: "#{app}.flycast", port: @gateway_port},
         image_ref: image_ref_from_create_response(resp_body)
       }}
    end
  end

  # Build a content-addressed image string from Fly's create-machine
  # response. Format: `<image-url>@<digest>` (e.g.
  # `registry.fly.io/gbrain-runtime-openclaw:latest@sha256:abc…`).
  # Falls back to the requested image string if Fly hasn't resolved a
  # digest yet (rare — Fly resolves at machine-create time, but the
  # platform sometimes races and returns the create response before
  # the puller finishes; the next inspect_machine call backfills).
  @doc false
  def image_ref_from_create_response(body) when is_map(body) do
    requested = get_in(body, ["config", "image"])
    digest = get_in(body, ["image_ref", "digest"])
    compose_image_ref(requested, digest)
  end

  def image_ref_from_create_response(_), do: nil

  @doc """
  Compose a content-addressed image string from the requested image +
  the resolved digest. Public so the backfill task and create-machine
  path share the same shape. Returns nil only when both pieces are
  missing.
  """
  @spec compose_image_ref(String.t() | nil, String.t() | nil) :: String.t() | nil
  def compose_image_ref(nil, nil), do: nil
  def compose_image_ref(requested, nil) when is_binary(requested), do: requested
  def compose_image_ref(nil, digest) when is_binary(digest), do: digest

  def compose_image_ref(requested, digest) when is_binary(requested) and is_binary(digest) do
    # Idempotent — if the requested string already carries the digest
    # (e.g., a re-run of the backfill task feeding the prior composite
    # string back through), don't double-append.
    if String.contains?(requested, "@" <> digest) do
      requested
    else
      "#{requested}@#{digest}"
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

    body = %{
      "name" => name,
      "region" => region,
      "config" => config_block
    }

    # Per-runtime kernel posture (drop caps, seccomp, read-only
    # paths). On Fly today this is a documented no-op — the
    # Machines API doesn't expose the relevant fields — but the
    # call site exists so a future Fly release lights up the fence
    # without changing every create_machine caller. See
    # `GBrain.Infra.KernelPosture.for_fly/2`.
    apply_kernel_posture(body, opts, image)
  end

  defp apply_kernel_posture(body, opts, image) do
    runtime_id = opts[:runtime_id] || KernelPosture.runtime_id_from_image(image)

    case runtime_id do
      nil -> body
      id -> KernelPosture.for_fly(body, KernelPosture.for_runtime!(id))
    end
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

    # Deletes the machine instance ONLY — preserves the app, the
    # volume, and the flycast IP. The facade calls this from both
    # `Machines.destroy/1` (terminal teardown, where it's followed by
    # `destroy_volume + destroy_app`) and `Machines.recreate/2`
    # (volume-preserving rebuild, where the app + volume must
    # survive). An earlier version of this callback deleted the whole
    # app, which broke recreate by cascading the volume that the next
    # `create_machine` was about to mount.
    case delete("/apps/#{app}/machines/#{machine_id}?force=true") do
      {:ok, _} -> :ok
      {:error, %{status: 404}} -> :ok
      {:error, _} = err -> err
    end
  end

  @doc """
  Terminal teardown of a tenant's Fly app — deletes the app and
  cascades everything inside (machine, volume, flycast IP). Called
  from the facade's destroy path AFTER `destroy_machine + destroy_volume`
  as a belt-and-suspenders sweep; in practice the cascade does the
  real work and the prior callbacks are 404s.
  """
  @spec destroy_app(opts :: keyword()) :: :ok | {:error, term()}
  def destroy_app(opts \\ []) do
    app = require_app!(opts)
    _ = Safety.assert_safe!(app)

    Logger.warning("[fly] destroy_app app=#{app}")

    case delete("/apps/#{app}?force=true") do
      {:ok, _} -> :ok
      {:error, %{status: 404}} -> :ok
      {:error, _} = err -> err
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
  def endpoint(_name, opts, port) when is_integer(port) do
    app = require_app!(opts)
    {:ok, %{host: "#{app}.flycast", port: port}}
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

    # `config.image` is the ref string we asked Fly to use ("…:latest"
    # — possibly mutable). `image_ref.digest` is the immutable SHA the
    # machine actually pulled and is currently running. The mothership
    # uses the digest to detect drift across machines that all asked
    # for `:latest` but landed on different builds.
    requested_image = get_in(body, ["config", "image"]) || Map.get(body, "image_ref")
    actual_digest = get_in(body, ["image_ref", "digest"])

    %{
      state: state,
      restart_count: count_restarts(events),
      events: events,
      image_ref: requested_image,
      image_digest: actual_digest,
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
    as = Keyword.get(opts, :as, :gbrain)
    body = %{"command" => wrap_exec(cmd, as)}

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
  Ask Fly which machine is currently attached to a given volume. The
  volume → machine mapping is 1:1 by platform contract (a volume can
  only be attached to one machine at a time), so this is the right
  authority when the mothership's stored `external_id` may have
  drifted — e.g. after a destroy+recreate caused by hardware
  migration, region failover, or operator action.

  Returns:
    * `{:ok, machine_id}` — the volume is attached to `machine_id`.
    * `{:ok, :orphan}` — volume exists but no machine is attached.
      User-visible "agent has no machine" is the truthful state;
      caller should not invent a machine.
    * `{:error, :volume_gone}` — volume itself is gone (404 from Fly).
    * `{:error, reason}` — transport / API failure.
  """
  @impl true
  def find_machine_for_volume(volume_id, opts)
      when is_binary(volume_id) and is_list(opts) do
    app_name = require_app!(opts)

    case get("/apps/#{app_name}/volumes/#{volume_id}") do
      {:ok, %{"attached_machine" => machine_id}}
      when is_binary(machine_id) and machine_id != "" ->
        {:ok, machine_id}

      {:ok, %{"attached_machine_id" => machine_id}}
      when is_binary(machine_id) and machine_id != "" ->
        {:ok, machine_id}

      {:ok, _body} ->
        {:ok, :orphan}

      {:error, %{status: 404}} ->
        {:error, :volume_gone}

      {:error, _} = err ->
        err
    end
  end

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

  @doc """
  Wrap an exec command for the requested identity. Fly's Machines API
  has no native `user` field, so we shell out via `runuser` (root → any
  user) or `sudo` (platform → tenant or root) to setuid.

  Identities (issue #263 — three-user model):

    * `:platform` — v2 brains, default for mothership ops. Same uid as
      the supervised parent of supervisord on v2; gets HOME=/data/platform.
    * `:tenant` — v2 brains, customer/agent identity. HOME=/data/tenant
      (where openclaw + postgres live).
    * `:root` — v2 brains, rare kernel-y ops. Runs the command as the
      Fly init's existing root.
    * `:gbrain` — legacy v1 brains, the single workload user.
      HOME=/data (the v1 layout's volume root).

  HOME is forced via `env HOME=…` because runuser/sudo otherwise reset
  HOME to the target user's /etc/passwd entry — which on v2 brains
  points at /home/<user>, a symlink to /data/<user> (so it works
  either way), but the explicit set is load-bearing on v1 brains
  (see invariant #3 in docs/runbooks/harness-runtime-invariants.md).
  """
  @spec wrap_exec([String.t()], :platform | :tenant | :root | :gbrain) :: [String.t()]
  def wrap_exec(cmd, :platform) when is_list(cmd) do
    ["runuser", "-u", "platform", "--", "env", "HOME=/data/platform"] ++ cmd
  end

  def wrap_exec(cmd, :tenant) when is_list(cmd) do
    ["runuser", "-u", "tenant", "--", "env", "HOME=/data/tenant"] ++ cmd
  end

  def wrap_exec(cmd, :root) when is_list(cmd) do
    # Run as the Fly init's existing root — no setuid needed.
    cmd
  end

  def wrap_exec(cmd, :gbrain) when is_list(cmd) do
    ["runuser", "-u", "gbrain", "--", "env", "HOME=/data"] ++ cmd
  end

  @doc """
  Backwards-compat alias for the legacy v1 wrapper. New code should
  call `wrap_exec/2` with an explicit identity.
  """
  @deprecated "Use wrap_exec/2 with an explicit identity (`:platform | :tenant | :root | :gbrain`)."
  @spec wrap_exec_as_gbrain([String.t()]) :: [String.t()]
  def wrap_exec_as_gbrain(cmd) when is_list(cmd), do: wrap_exec(cmd, :gbrain)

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
  mothership's known machine ids, bucket every `gbrain-app-<id>` app
  into orphan / missing / unknown.

  * **orphan**: a `gbrain-app-<id>` app exists in Fly but no DB row
    points at that machine_id. Probably a destroyed machine whose app
    delete failed.
  * **missing**: a DB row says a machine exists but no corresponding
    Fly app does. Probably a provision that crashed mid-flight.
  * **unknown**: every other app in the org — control plane, runtime
    image registry, anything explicitly allowlisted, etc.
  """
  @spec classify_drift([String.t()], [integer()]) :: GBrain.Infra.MachineAdapter.drift()
  def classify_drift(live_names, known_machine_ids) do
    allowlist = Application.get_env(:gbrain, :fly, []) |> Keyword.get(:allowlisted_apps, [])
    known_set = MapSet.new(known_machine_ids)

    {tenant_apps, other_apps} =
      Enum.split_with(live_names, &Regex.match?(~r/^gbrain-app-\d+$/, &1))

    live_ids =
      tenant_apps
      |> Enum.map(&Safety.machine_id_from_app!/1)
      |> MapSet.new()

    orphans =
      tenant_apps
      |> Enum.filter(fn name ->
        not MapSet.member?(known_set, Safety.machine_id_from_app!(name))
      end)

    missing =
      known_set
      |> MapSet.difference(live_ids)
      |> Enum.map(fn id -> %{name: "gbrain-app-#{id}", machine_id: id} end)

    unknown = Enum.reject(other_apps, &(&1 in allowlist))

    %{orphans: orphans, missing: missing, unknown: unknown}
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

  defp assert_no_public_ips(app_name) do
    _ = Safety.assert_safe!(app_name)

    case GBrain.Infra.Adapters.Fly.GraphQL.list_ip_addresses(app_name) do
      {:ok, ips} ->
        check_ips(app_name, ips)

      {:error, reason} ->
        {:error, {:ip_audit_failed, %{app: app_name, reason: reason}}}
    end
  end

  defp check_ips(app_name, ips) do
    public =
      Enum.reject(ips, fn ip ->
        type = ip[:type] || ip["type"]
        type in ["private_v6", "private_v4"]
      end)

    if public == [] do
      :ok
    else
      types = Enum.map(public, &(&1[:type] || &1["type"])) |> Enum.uniq()
      {:error, {:public_ips_present, %{app: app_name, types: types}}}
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

  # Default per-call timeout for Fly Machines API. Most ops respond in
  # under a second; create_machine on a fresh app can run 5-10s during
  # the image pull. 15s is a forgiving ceiling that still keeps Oban
  # workers from wedging — they'd previously inherit Req's silent
  # 15s default, but explicit is better than implicit, and we want a
  # single knob to bump if Fly slows down at scale.
  @api_timeout_ms 15_000

  # Per-call Req opts pulled from app env so tests can inject a
  # `plug: {Req.Test, :fly_adapter}` adapter without touching the
  # call sites. Production reads `[]`.
  defp req_opts do
    Application.get_env(:gbrain, :fly_req_opts, [])
  end

  defp post(path, body) do
    Req.post(
      "#{@api_base}#{path}",
      [
        json: body,
        headers: headers(),
        receive_timeout: @api_timeout_ms,
        retry: false
      ] ++ req_opts()
    )
    |> handle()
  end

  defp put(path, body) do
    Req.put(
      "#{@api_base}#{path}",
      [
        json: body,
        headers: headers(),
        receive_timeout: @api_timeout_ms,
        retry: false
      ] ++ req_opts()
    )
    |> handle()
  end

  defp delete(path) do
    Req.delete(
      "#{@api_base}#{path}",
      [
        headers: headers(),
        receive_timeout: @api_timeout_ms,
        retry: false
      ] ++ req_opts()
    )
    |> handle()
  end

  defp get(path) do
    Req.get(
      "#{@api_base}#{path}",
      [
        headers: headers(),
        receive_timeout: @api_timeout_ms,
        retry: false
      ] ++ req_opts()
    )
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
