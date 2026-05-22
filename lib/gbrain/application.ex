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
    # Boot-time secret hygiene. `check_boot_env!` raises if a
    # high-stakes secret shape (Anthropic, OpenAI, Fly, Stripe, Google
    # OAuth) appears in OS env outside the legitimate transient slots —
    # refuse to boot in a leaky state. `drop_boot_secrets` then clears
    # the legitimate slots (FLY_ACCESS_TOKEN, CREDENTIALS_KEY, ...) now
    # that config/runtime.exs has copied them into Application config:
    # this keeps them out of /proc/<pid>/environ and out of child
    # processes that inherit our env. See `GBrain.Secrets` + the
    # `:tenant_env_allowlist` on `GBrain.Machines` for the full
    # defense-in-depth picture.
    GBrain.Secrets.check_boot_env!()
    GBrain.Secrets.drop_boot_secrets()

    # In-process counters surfaced on /ministry/system. Always on —
    # cheap (one persistent_term + one :counters ref), and we want
    # the dev surface to behave the same shape as prod's. The
    # :logger handler bumps `:logger_error` / `:logger_warning` on
    # every error/warning log emission so the system page can show
    # "errors since boot" without standing up a real metric backend.
    GBrain.Telemetry.Counters.attach()
    :logger.add_handler(:gbrain_counters, GBrain.Telemetry.Counters, %{})

    # Sentry's :logger handler catches anything logged at :error or
    # above (Oban worker crashes, GenServer terminates, raw
    # Logger.error calls) and forwards it as a Sentry event. Gated to
    # :prod builds — dev/test crashes stay local. The DSN itself is
    # also only set in prod (see config/prod.exs), so this is
    # belt-and-suspenders.
    if @sentry_enabled do
      :logger.add_handler(:sentry_handler, Sentry.LoggerHandler, %{})

      # CODE RED fire alarm — scan every log emission for high-stakes
      # secret shapes. Last line of defense; if a real provider key
      # ever reaches a log line, every layer above this failed and we
      # want a fatal Sentry event in the next 60s. See
      # `GBrain.Secrets.LoggerAlarm`. Gated to :prod so dev debugging
      # of real keys (e.g., on a local credentials test) doesn't page.
      GBrain.Secrets.LoggerAlarm.attach()
    end

    children =
      [
        GBrainWeb.Telemetry,
        GBrain.Repo,
        GBrain.Vault,
        {DNSCluster, query: Application.get_env(:gbrain, :dns_cluster_query) || :ignore},
        {Phoenix.PubSub, name: GBrain.PubSub},

        # HTTP pool dedicated to Swoosh's Resend (and any future
        # API-based mail adapter). Kept separate from the request-path
        # Req client so mail throughput can't starve user requests and
        # vice versa. Inert in dev/test where the adapter is Local/Test.
        {Finch, name: GBrain.Finch},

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
        GBrain.Harnesses.PendingRegistry,
        # Single-flight coordinator for press-plate variant
        # resizing. The supervisor sits above the coalescer because
        # `Task.Supervisor.async_nolink` calls need it up before any
        # caller routes through. See VariantCoalescer for the why.
        {Task.Supervisor,
         name: GBrain.Branding.VariantTaskSup,
         max_restarts: 50,
         max_seconds: 60,
         max_children: 200},
        GBrain.Branding.VariantCoalescer,
        # Background plate-generation jobs (OpenAI + bucket upload).
        # Unlinked from any LV so a tab close doesn't kill an
        # in-flight $0.40 OpenAI call. See GBrain.Branding.PlateJob.
        {Task.Supervisor,
         name: GBrain.Branding.GeneratorTaskSup,
         max_restarts: 50,
         max_seconds: 60,
         max_children: 50},
        GBrain.RateLimit,
        {Oban, Application.fetch_env!(:gbrain, Oban)}
      ] ++ health_monitor_child() ++ [GBrainWeb.Endpoint]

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

  # Health monitor — single GenServer that ticks every 30s, probes each
  # runnable machine, writes transitions, broadcasts on PubSub. See
  # docs/healthcheck.md for the full system.
  #
  # Only started when the Phoenix server is actually running (i.e.,
  # when `phx.server` is the launch task). One-off `mix run -e ...`
  # invocations and mix tasks (`mix gbrain.harness.info` etc.) boot
  # the OTP application but don't serve traffic — they should NOT
  # start their own HealthMonitor. Multiple monitors against the same
  # DB race each other writing health rows, which manifests as the UI
  # flapping between healthy and degraded as different probes win
  # different ticks. (Captured in docs/harness-failure-modes.md.)
  defp health_monitor_child do
    # `Phoenix.Endpoint.server?/2` returns true only when the Phoenix
    # server is actually serving — i.e., `mix phx.server` was the
    # launcher (or `PHX_SERVER=true` in a release). It's false for
    # bare `mix run -e ...`, bare `mix gbrain.harness.info`, or
    # `MIX_ENV=test`. Use that as the single source of truth.
    if Phoenix.Endpoint.server?(:gbrain, GBrainWeb.Endpoint),
      do: [GBrain.HealthMonitor, GBrain.Fleet.Recovery],
      else: []
  end
end
