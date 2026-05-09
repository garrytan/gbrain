defmodule GBrain.Infra.Adapters.Fly do
  @moduledoc """
  Fly Machines API adapter — **one Fly app per brain** (app-per-tenant
  pattern, per Fly's [Custom Private Networks](https://fly.io/docs/networking/custom-private-networks/)
  documentation).

  ## Network lockdown for tenant apps

  Each tenant app is provisioned with the smallest possible blast
  radius:

    * **Custom 6PN per app.** `network: <app_name>` on the create
      call puts the app on its own private network. Per Fly's docs,
      custom networks are kernel-isolated by eBPF: a tenant cannot
      reach peer tenants on their networks, cannot resolve their
      `.flycast` / `.internal` hostnames, and cannot send traffic
      to them.
    * **No public IPs.** We only allocate a Flycast IP
      (`type: "private_v6"`); we never call `/apps/<app>/ips` with
      `v4` or `v6`. After `ensure_app/1` we audit the app's IPs
      and abort if anything public has snuck in. So the tenant has
      no inbound route from the internet — the runtime port is
      reachable only over Flycast, only from inside the Fly org.
    * **Only the mothership reaches tenants.** Mothership →
      tenant goes via `<app>.flycast:18789` (the openclaw gateway
      port — same as `Adapters.Docker.@gateway_port`); cross-6PN
      works from the default 6PN of any same-org app. Tenants
      don't need to call back into the mothership; we drive them
      by EXEC over the Machines API control plane (HTTPS at
      `api.machines.dev`, not 6PN).
    * **Outbound internet stays open.** Custom-6PN machines retain
      NAT64 egress to the public internet via Fly's edge, so the
      tenant can call LLMs, scrape public sources, etc.

  Net effect: no inbounds except from the mothership, no peer
  visibility, outbound internet works.

  ## Safety against control-plane self-destruction

  Every URL the adapter constructs routes through
  `GBrain.Infra.Adapters.Fly.Safety` — the single point of truth for
  app-name construction and validation. Five independent layers
  protect the control plane and peer targets from accidental
  destruction (allowlist regex, blocklist, cross-target rejection,
  pre-flight verification, plus structural construction). See
  `docs/plans/fly-adapter.md` for the design.

  ## Configuration (`config :gbrain, :fly`)

    * `:api_token` — Fly API token (org-scoped is fine; the safety
      layer is what stops it from touching the control plane)
    * `:org_slug` — Fly org slug to create new tenant apps in
    * `:region` — default region for new apps + machines

  Per-tenant compute specs (image, machine size, RAM, volume size)
  come from the brain's plan, not from this config —
  `priv/plans/<id>/plan.md` carries the `docker:` and `fly:` blocks
  the orchestrator (`GBrain.Harnesses`) reads at provision time. That
  way a "starter" plan and a "pro" plan running on the same
  mothership get different machine sizes without an env-var
  redeploy.

  The deploy target (`staging`/`production`) is read separately from
  `Application.get_env(:gbrain, :target)`, set by `runtime.exs` from
  `GBRAIN_TARGET`. App names embed the target so a staging mothership
  can never structurally name a production app.
  """

  @behaviour GBrain.Infra.MachineAdapter

  alias GBrain.Infra.Adapters.Fly.Safety

  require Logger

  @api_base "https://api.machines.dev/v1"

  # Port the openclaw gateway listens on inside the runtime image.
  # Openclaw hardcodes 18789 (matches Adapters.Docker.@gateway_port).
  # The previous value here was 8787 — picked at random without
  # verifying — which left mothership→brain Flycast traffic dead:
  # the Fly service routed flycast:8787 to internal 8787, but
  # nothing in the container listened there, so every exec/chat
  # call timed out and the chat surface looked permanently broken.
  @gateway_port 18_789

  # Port the openclaw-to-gbrain-host plugin's notes HTTP server binds
  # on inside the runtime image. Must match Adapters.Docker.@notes_port
  # and the plugin's `startNotesServer` default. Listed as a separate
  # Fly service so the flycast proxy forwards it to the container.
  @notes_port 18_790

  # ── App lifecycle ─────────────────────────────────────────────────

  @impl true
  def ensure_app(harness_id) when is_integer(harness_id) do
    app_name = Safety.tenant_app_name!(harness_id)
    network = app_name
    org = org_slug!()

    body = %{
      "app_name" => app_name,
      "org_slug" => org,
      "network" => network
    }

    Logger.info("[fly] ensure_app harness=#{harness_id} app=#{app_name} org=#{org}")

    # IP allocation + audit live on Fly's GraphQL API
    # (`api.fly.io/graphql`), not the Machines REST endpoint, so they
    # go through `Adapters.Fly.GraphQL`. Both calls are mandatory for
    # the per-tenant 6PN isolation model:
    #
    #   * Flycast lets the mothership reach a tenant across networks
    #     without merging them onto a shared 6PN.
    #   * The post-create audit refuses to provision a workload onto
    #     an app that for any reason has a non-`private_v6` IP — even
    #     though we never ask for one, this is layered defense
    #     against drift.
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
      # 422 "name has already been taken" — by us, on a previous
      # provision attempt — is benign for an idempotent flow.
      {:error, %{status: 422}} -> {:ok, :existing}
      {:error, _} = err -> err
    end
  end

  # After create, verify Fly placed the app where we asked. If the
  # token was scoped to a different org, or Fly silently put us on
  # the default network, this catches it before we boot a workload.
  defp assert_app_org_and_network!(app_name, expected_org) do
    _ = Safety.assert_safe!(app_name)

    case get("/apps/#{app_name}") do
      {:ok, app} ->
        # Safety.assert_safe!/1 returns the name on success (and
        # raises on unsafe), per its @spec. Binding to :ok crashes
        # on the happy path — see test below.
        _ = Safety.assert_safe!(app["name"] || app_name)
        actual_org = get_in(app, ["organization", "slug"]) || app["organization_slug"]
        actual_network = app["network"]

        cond do
          is_binary(actual_org) and actual_org != expected_org ->
            raise """
            REFUSING to provision: tenant app #{app_name} landed in
            org #{inspect(actual_org)} but config :org_slug is
            #{inspect(expected_org)}. Aborting before any workload
            attaches.
            """

          is_binary(actual_network) and actual_network != app_name ->
            raise """
            REFUSING to provision: tenant app #{app_name} is on
            network #{inspect(actual_network)}, expected its own
            custom 6PN named #{inspect(app_name)}. Without that
            isolation, peer tenants would be reachable.
            """

          true ->
            :ok
        end

      {:error, reason} ->
        raise "Fly: could not GET /apps/#{app_name} for post-create audit: #{inspect(reason)}"
    end
  end

  @impl true
  def destroy_app(harness_id) when is_integer(harness_id) do
    app_name = Safety.tenant_app_name!(harness_id)

    Logger.warning("[fly] destroy_app harness=#{harness_id} app=#{app_name}")

    # Pre-flight: GET the app, verify it really is this brain's app
    # before issuing the cascading destroy.
    case get("/apps/#{app_name}") do
      {:ok, app} ->
        :ok = Safety.assert_belongs_to_harness!(app, harness_id)

        case delete("/apps/#{app_name}") do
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
      {:ok, %{"id" => id}} ->
        # Endpoint resolves via Flycast — `<app>.flycast` works from
        # the mothership's default 6PN within the same org.
        {:ok, %{id: id, endpoint: %{host: "#{app}.flycast", port: @gateway_port}}}

      {:error, _} = err ->
        err
    end
  end

  @doc false
  # Pure, no-HTTP construction of the Machines-API create body.
  # Lifted out of `create_machine/2` so tests can assert on the
  # exact JSON shape (services list, mounts, guest) without
  # standing up an HTTP fake. This is the contract the Fly proxy
  # reads — drift between this body and the runtime image (e.g.
  # adding a sidecar port to the image but forgetting to declare
  # the service here) silently breaks flycast routing.
  def build_create_machine_body(name, opts) do
    image = opts[:image] || raise "Fly adapter: :image opt is required (set in plan frontmatter)"
    size = opts[:size] || raise "Fly adapter: :size opt is required (set in plan.fly.size)"
    memory_mb = opts[:memory_mb] || raise "Fly adapter: :memory_mb opt is required"
    env = opts[:env] || []
    volume_id = opts[:volume_id]
    region = opts[:region] || config(:region, "ord")

    # The `services` block is what the Fly proxy forwards to the
    # container. Since the only IP on this app is the Flycast
    # `private_v6` (we audit this in `ensure_app/1`), these services
    # are reachable only over Flycast — i.e., only from the
    # mothership's default 6PN within the same org. Custom-6PN
    # peers (other tenants) cannot resolve `<app>.flycast` and
    # cannot route to it.
    # Fly L1 health checks (per docs/healthcheck.md). Opt-in via
    # `:health_check_path` — if set, Fly polls that path and the
    # mothership reads the verdict via `Adapters.Fly.machine_health/2`.
    # Memory provisioning sets it; Harness provisioning leaves it off
    # until OpenClaw exposes /health (Phase 7.8). With no checks
    # configured, machine_health returns :unknown — handled gracefully
    # by HealthDerivation.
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
      # The Machines API doesn't take Fly's `<kind>-cpu-<n>x` shorthand
      # — that's a flyctl convenience. The raw API needs `cpu_kind` +
      # `cpus` separately, so split the plan's `size` here. The plan
      # frontmatter keeps the shorthand because it's familiar (and
      # what every Fly doc uses) but the adapter has to translate.
      "guest" => Map.merge(parse_fly_size!(size), %{"memory_mb" => memory_mb})
    }

    config_block =
      if volume_id do
        Map.put(config_block, "mounts", [%{"volume" => volume_id, "path" => "/data"}])
      else
        config_block
      end

    %{
      "name" => machine_name(name),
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

    # Defense layer: assert the targeted app name matches our tenant
    # pattern (and our current target). `Safety.assert_safe!` raises
    # if it doesn't, so the adapter physically can't issue a DELETE
    # against a control-plane app or a cross-target tenant.
    _ = Safety.assert_safe!(app)

    Logger.warning("[fly] destroy_machine app=#{app} machine=#{machine_id}")

    # Pre-flight: GET the machine. The Machines API doesn't carry
    # `app_name` in the body — the binding is the URL path. So if
    # `/apps/<app>/machines/<id>` returns 200, the machine genuinely
    # lives in `app`. If it returns 404, the machine doesn't exist
    # in `app`, so either it's already gone or it was never there;
    # either way we don't issue the DELETE.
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
  def endpoint_for(_name, opts \\ []) do
    # The endpoint is fully determined by the app name + the gateway
    # port we currently use. No round-trip to the platform — repair
    # is an in-process restamp.
    app = require_app!(opts)
    {:ok, %{host: "#{app}.flycast", port: @gateway_port}}
  end

  @impl true
  def notes_endpoint_for(_name, opts \\ []) do
    # Same flycast host, different port. The notes service is declared
    # alongside the gateway in `create_machine/2`, so flycast forwards
    # both. No host port mapping in Fly — container ports are exposed
    # directly via the declared services.
    app = require_app!(opts)
    {:ok, %{host: "#{app}.flycast", port: @notes_port}}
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

  Fly's `checks` array has entries like:
    %{"name" => "http", "status" => "passing", "output" => "...", ...}

  Status values: "passing" | "warning" | "critical" | "starting".
  We aggregate to the worst-case across checks.

  No `checks` array OR empty array means the machine config didn't
  include a `services.checks` block — surface as `:unknown` so the
  monitor can flag the missing config.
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
  Normalize a Fly Machines API `GET /apps/<app>/machines/<id>`
  response into the adapter-neutral snapshot the classifier consumes.
  Public so tests can drive it with captured payloads without
  stubbing the HTTP layer.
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

  # Fly events are shaped like:
  #   %{"type" => "exit", "status" => "stopped",
  #     "request" => %{"exit_event" => %{"exit_code" => 1, "oom_killed" => false}},
  #     "timestamp" => 1714323727123, ...}
  # Times are ms-since-epoch ints. Drop anything we can't parse.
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

  # Restart count = number of `exit`-type events since the most recent
  # `launch` (Fly's "this is a fresh deploy" event). If we don't see a
  # launch in the window, count everything; conservative.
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
    # Fly's Machines API exec runs as the container's default user
    # (root in our image — the entrypoint needs root for the volume
    # chown + supervisord). Wrap in `runuser -u gbrain --` so
    # mothership-invoked commands match the supervised workload's
    # uid. Symmetric with Docker.exec's `--user gbrain` flag — the
    # Fly API has no native `user` field, so we wrap. Without this,
    # readiness probes / pairing approvals could leave root-owned
    # state on the volume that locks out subsequent gbrain writes
    # (we hit this exact race on Docker; the Fly side hasn't bitten
    # us in production but the same window theoretically exists).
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
  List every app in the configured Fly org. Used by the drift
  janitor to compare live Fly state against the brains DB. Read-only;
  doesn't require an `:app_name` opt. Returns `{:ok, [%{"name" => …}]}`
  with whatever shape Fly's response carries.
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
  @spec per_call_opts(integer()) :: keyword()
  def per_call_opts(harness_id) when is_integer(harness_id) do
    [app_name: GBrain.Infra.Adapters.Fly.Safety.tenant_app_name!(harness_id)]
  end

  @doc """
  Wrap an exec command in `runuser -u gbrain -- env HOME=/data` so
  it runs with the same uid as the supervised workload AND with
  HOME pointing at the persistent volume. Public so tests can
  exercise the wrap shape without standing up an HTTP fake.

  Background: Fly's Machines API exec endpoint runs as the
  container's default user (root in our image). Symmetric to
  Docker.exec's `--user gbrain` flag — Fly has no native `user`
  field, so we wrap.

  The `env HOME=/data` part is non-optional. Per
  `docs/runbooks/brain-runtime-invariants.md` invariant #3:
  `runuser -u gbrain` resets HOME to gbrain's /etc/passwd entry
  (`/home/gbrain`), not the Dockerfile's `ENV HOME=/data`. Without
  this override, the openclaw CLI reads its config from
  `/home/gbrain/.openclaw/` (empty) instead of
  `/data/.openclaw/openclaw.json` (the real config), and every
  health/exec call returns "unauthorized: gateway token missing"
  even when the gateway itself is healthy.
  """
  @spec wrap_exec_as_gbrain([String.t()]) :: [String.t()]
  def wrap_exec_as_gbrain(cmd) when is_list(cmd) do
    ["runuser", "-u", "gbrain", "--", "env", "HOME=/data"] ++ cmd
  end

  @doc """
  Drift classifier for the Fly fleet. Pulls the live app list,
  compares against the mothership's known brain ids, and returns
  per-bucket diffs. Surfaces from `Harnesses.audit_tenant_drift/0`
  through the adapter callback so context code stays
  provider-neutral.
  """
  @impl true
  @spec audit_drift([integer()]) ::
          {:ok, :not_applicable | GBrain.Infra.MachineAdapter.drift()} | {:error, term()}
  def audit_drift(known_harness_ids) when is_list(known_harness_ids) do
    case list_org_apps() do
      {:ok, []} ->
        {:ok, :not_applicable}

      {:ok, apps} ->
        live_names = for app <- apps, name = app["name"], is_binary(name), do: name
        {:ok, classify_drift(live_names, known_harness_ids)}

      {:error, _} = err ->
        err
    end
  end

  @doc """
  Pure classifier — given the live tenant-app names and the
  mothership's known brain ids, bucket every name into orphan /
  missing / unknown. Public so tests can exercise the logic
  without standing up a fake adapter that fetches the list.
  """
  @spec classify_drift([String.t()], [integer()]) :: GBrain.Infra.MachineAdapter.drift()
  def classify_drift(live_names, known_harness_ids) do
    target = GBrain.Infra.Adapters.Fly.Safety.current_target!()
    mothership = "gbrain-#{target}"
    allowlist = Application.get_env(:gbrain, :fly, []) |> Keyword.get(:allowlisted_apps, [])

    expected_tenant_names =
      known_harness_ids
      |> Enum.map(&GBrain.Infra.Adapters.Fly.Safety.tenant_app_name!/1)
      |> MapSet.new()

    live_set = MapSet.new(live_names)

    orphans =
      live_names
      |> Enum.filter(&GBrain.Infra.Adapters.Fly.Safety.is_tenant_app?/1)
      |> Enum.reject(&MapSet.member?(expected_tenant_names, &1))

    missing =
      expected_tenant_names
      |> MapSet.difference(live_set)
      |> MapSet.to_list()
      |> Enum.map(fn name -> %{name: name, harness_id: harness_id_from_tenant_name(name)} end)

    unknown =
      Enum.reject(live_names, fn name ->
        name == mothership or
          GBrain.Infra.Adapters.Fly.Safety.is_tenant_app?(name) or
          name in allowlist
      end)

    %{orphans: orphans, missing: missing, unknown: unknown}
  end

  # Reverse the `gbrain-tenant-<target>-<id>` shape from
  # Fly.Safety.tenant_app_name! into a `harness_id` integer. nil if
  # parsing fails (defensive — this drives a UI report, not control
  # flow).
  defp harness_id_from_tenant_name(name) do
    case Regex.run(~r/-(\d+)$/, name) do
      [_, id_str] ->
        case Integer.parse(id_str) do
          {id, ""} -> id
          _ -> nil
        end

      _ ->
        nil
    end
  end

  # ── Naming helpers ──────────────────────────────────────────────

  @spec machine_name(String.t()) :: String.t()
  def machine_name(name), do: "gbrain-" <> name

  # Translate Fly's "shared-cpu-2x" / "performance-1x" / etc. into the
  # `cpu_kind` + `cpus` keys the Machines API expects. Lives next to
  # machine_name/1 so the adapter's name-shaping is in one place.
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

  @spec volume_name(String.t()) :: String.t()
  def volume_name(name), do: "gbrain_" <> String.replace(name, "-", "_")

  # ── Internals ───────────────────────────────────────────────────

  # Every URL goes through here. Pulls `:app_name` from opts,
  # validates it via the Safety module, returns it for interpolation.
  # No URL is ever constructed from a raw config string — even one
  # we set ourselves at boot. The check is defense-in-depth.
  defp require_app!(opts) do
    case Keyword.fetch(opts, :app_name) do
      {:ok, name} ->
        Safety.assert_safe!(name)

      :error ->
        raise """
        Fly adapter call missing :app_name opt.
        Callers must pass `app_name: GBrain.Infra.Adapters.Fly.Safety.tenant_app_name!(harness)`.
        """
    end
  end

  # Flycast IP allocation. Goes through GraphQL (api.fly.io/graphql),
  # not the Machines REST endpoint — the Machines API doesn't expose
  # IP management. `GraphQL.allocate_flycast_ip/2` is idempotent: if
  # the IP already exists, it re-queries and returns the same
  # address, so callers don't need to branch on first-vs-subsequent.
  defp ensure_flycast_ip(app_name) do
    _ = Safety.assert_safe!(app_name)

    case GBrain.Infra.Adapters.Fly.GraphQL.allocate_flycast_ip(app_name) do
      {:ok, _addr} -> :ok
      {:error, _} = err -> err
    end
  end

  # Tenant apps must never have a public IP. We only ever ask Fly
  # for `private_v6` (Flycast); if anything else is present — a
  # public v4/v6 from a leftover state, a console mistake, anything
  # — abort. The mothership will not provision a workload onto an
  # app that has a route from the public internet.
  #
  # Layered defense, not the primary defense: we don't allocate
  # public IPs anywhere in the codebase, but if drift introduces
  # one, this check catches it before the workload boots.
  defp assert_no_public_ips!(app_name) do
    _ = Safety.assert_safe!(app_name)

    case GBrain.Infra.Adapters.Fly.GraphQL.list_ip_addresses(app_name) do
      {:ok, ips} ->
        check_ips!(app_name, ips)

      {:error, reason} ->
        # Fail closed — better to refuse the workload than to deploy
        # onto an app we can't audit.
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
      REFUSING to provision: tenant app #{app_name} has non-private IPs.
      Found types: #{inspect(types)}.
      Tenant apps must only have type=private_v6 (Flycast). Manually
      release the public IP(s) and retry, or destroy the app.
      """
    end
  end

  defp parse_state("started"), do: :started
  defp parse_state("starting"), do: :started
  defp parse_state("stopped"), do: :stopped
  defp parse_state("destroyed"), do: :missing
  defp parse_state("destroying"), do: :missing
  defp parse_state(_), do: :failed

  # Append Fly's HTTP healthcheck to a service block when
  # :health_check_path is set in opts. Defaults match
  # docker/runtimes/<id>/Dockerfile's HEALTHCHECK directive so
  # Docker dev and Fly prod treat the workload's /health the same way.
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
