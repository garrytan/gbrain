defmodule GBrain.Application do
  # See https://hexdocs.pm/elixir/Application.html
  # for more information on OTP Applications
  @moduledoc false

  use Application
  use Boundary, top_level?: true, deps: [GBrain, GBrainWeb]

  # Resolved at compile time — `Mix` doesn't exist inside a release,
  # so we can't call `Mix.env()` from `start/2` directly. Capturing
  # the value here bakes a literal `true`/`false` into the BEAM.
  @sentry_enabled Mix.env() == :prod

  @impl true
  def start(_type, _args) do
    # Sentry's :logger handler catches anything logged at :error or
    # above (Oban worker crashes, GenServer terminates, raw
    # Logger.error calls) and forwards it as a Sentry event. Gated to
    # :prod builds — dev/test crashes stay local. The DSN itself is
    # also only set in prod (see config/prod.exs), so this is
    # belt-and-suspenders.
    if @sentry_enabled do
      :logger.add_handler(:sentry_handler, Sentry.LoggerHandler, %{})
    end

    children = [
      GBrainWeb.Telemetry,
      GBrain.Repo,
      GBrain.Vault,
      {DNSCluster, query: Application.get_env(:gbrain, :dns_cluster_query) || :ignore},
      {Phoenix.PubSub, name: GBrain.PubSub},

      # ── Per-brain supervision ──────────────────────────────────
      # Everything that talks to a brain instance lives under these
      # supervisors. They're tuned to absorb flap from misbehaving
      # instances (Docker daemon dropping, container crashloop, Fly
      # API hiccups) without taking down the supervisor itself —
      # because if a Task.Supervisor dies, every brain's tasks die
      # with it.
      #
      #   max_restarts/max_seconds: 50/60 instead of the default 3/5
      #     so we can survive bursts of failure.
      #   max_children: hard cap on concurrent in-flight tasks so a
      #     runaway loop can't exhaust process memory.
      {Task.Supervisor,
       name: GBrain.ChatTaskSupervisor, max_restarts: 50, max_seconds: 60, max_children: 500},
      {Registry, keys: :unique, name: GBrain.Harnesses.LogStreamerRegistry},
      {Task.Supervisor,
       name: GBrain.Harnesses.LogStreamerSupervisor,
       max_restarts: 50,
       max_seconds: 60,
       max_children: 500},
      GBrain.OpenClaw.PendingRegistry,
      GBrain.RateLimit,
      {Oban, Application.fetch_env!(:gbrain, Oban)},
      # CRDT-backed presence registry for brain agent liveness. Must
      # start before the Endpoint so any early connect attempts have a
      # tracker to register against.
      GBrain.Harnesses.AgentPresence,
      # Health monitor — single GenServer that ticks every 30s,
      # probes each runnable machine (Memory in V1; Harness in 7.8),
      # writes transitions to *_health tables, broadcasts on PubSub.
      # See docs/healthcheck.md for the full system.
      GBrain.HealthMonitor,
      GBrainWeb.Endpoint
    ]

    # The top-level supervisor itself gets a generous restart budget
    # too — a single flaky child shouldn't trigger a full BEAM exit
    # before the platform's own restart kicks in.
    opts = [
      strategy: :one_for_one,
      name: GBrain.Supervisor,
      max_restarts: 10,
      max_seconds: 60
    ]

    Supervisor.start_link(children, opts)
  end

  # Tell Phoenix to update the endpoint configuration
  # whenever the application is updated.
  @impl true
  def config_change(changed, _new, removed) do
    GBrainWeb.Endpoint.config_change(changed, removed)
    :ok
  end
end
