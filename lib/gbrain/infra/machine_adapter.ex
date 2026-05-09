defmodule GBrain.Infra.MachineAdapter do
  @moduledoc """
  Behaviour every backend (Docker for dev, Fly for prod) implements.

  Thin wrapper over the underlying platform. No business logic here —
  orchestration lives in `GBrain.Harnesses`. Adapters take a string `name`
  for naming containers, machines, and volumes — derived by the caller
  from `brain.id` (currently `b<id>`).

  ## App lifecycle (`ensure_app/1`, `destroy_app/1`)

  On Fly, each tenant brain runs in its own Fly app for kernel-level
  isolation (separate 6PN per app, eBPF-enforced). The orchestrator
  calls `ensure_app/1` before creating volumes/machines, and
  `destroy_app/1` after destroying them. On adapters where "app" is
  not a primitive (Docker, Stub), both are no-ops.

  ## `app_name` opt on per-resource ops

  All other callbacks accept an optional `:app_name` in opts. The
  Fly adapter requires it (every URL it builds is scoped to that
  app); Docker and Stub ignore it. Callers get the right value via
  `per_call_opts(harness_id)` — the adapter knows how to compute its
  own per-tenant opts (Fly: `[app_name: ...]`; Docker/Stub: `[]`)
  so callers in `GBrain.Harnesses` don't need to import Fly internals.
  """

  @type name :: String.t()
  @type harness_id :: integer()
  @type machine_id :: String.t()
  @type volume_id :: String.t()
  @type endpoint :: %{host: String.t(), port: non_neg_integer()}

  @typedoc """
  Free-form metadata applied to a created resource so we can later
  identify what the mothership owns (vs. unrelated containers/volumes
  on the same host) and which brain a given resource belongs to.

  Adapters that don't have a native label concept may ignore this
  option, but Docker and Fly both do.
  """
  @type labels :: [{String.t() | atom(), String.t() | atom()}]

  @callback ensure_app(harness_id()) :: :ok | {:error, term()}
  @callback destroy_app(harness_id()) :: :ok | {:error, term()}

  @callback create_volume(name :: name(), opts :: keyword()) ::
              {:ok, %{id: volume_id()}} | {:error, term()}

  @callback destroy_volume(volume_id(), opts :: keyword()) :: :ok | {:error, term()}

  @callback create_machine(name :: name(), opts :: keyword()) ::
              {:ok, %{id: machine_id(), endpoint: endpoint()}} | {:error, term()}

  @callback start_machine(machine_id(), opts :: keyword()) :: :ok | {:error, term()}
  @callback stop_machine(machine_id(), opts :: keyword()) :: :ok | {:error, term()}
  @callback restart_machine(machine_id(), opts :: keyword()) :: :ok | {:error, term()}
  @callback destroy_machine(machine_id(), opts :: keyword()) :: :ok | {:error, term()}

  @callback get_status(machine_id(), opts :: keyword()) ::
              {:ok, :started | :stopped | :failed | :missing} | {:error, term()}

  @typedoc """
  Provider-shaped event from the machine's recent history.

    * `type` — provider-native event tag (Fly: `"start"`, `"exit"`,
      `"launch"`, …; Docker: `"start"`, `"die"`, `"oom"`, …).
    * `status` — provider-native status string (may equal `type` on
      adapters that don't separate them).
    * `timestamp` — when the event happened, as `DateTime`.
    * `exit_code` — set on exit-style events; nil otherwise.
    * `oom_killed` — true if the runtime says the kernel killed it
      for OOM. Surfaces a "your container ran out of memory" tag in
      the diagnostic UI distinct from a plain crash.
  """
  @type machine_event :: %{
          required(:type) => String.t(),
          required(:status) => String.t(),
          required(:timestamp) => DateTime.t(),
          optional(:exit_code) => integer() | nil,
          optional(:oom_killed) => boolean()
        }

  @typedoc """
  Adapter-neutral snapshot of a single machine. Returned by
  `inspect_machine/2`. The provider-specific shape is normalized into
  a small set of keys the classifier consumes.

  `restart_count` is the runtime-platform's view of how many times
  the container has been restarted since last clean start. On Fly
  this is computed from the events stream (count of `exit`-type
  events since the most recent `launch`); on Docker it comes from
  `State.RestartCount` directly.

  `events` carries the most recent ~50 events newest-first so the
  classifier can recognise crash-loop patterns even when the
  platform's restart-count summary is stale.
  """
  @type machine_snapshot :: %{
          required(:state) => :started | :stopped | :failed | :missing,
          required(:restart_count) => non_neg_integer(),
          required(:events) => [machine_event()],
          optional(:image_ref) => String.t() | nil,
          optional(:exit_code) => integer() | nil,
          optional(:oom_killed) => boolean()
        }

  @doc """
  Reconstruct the canonical endpoint for a machine name *as the
  adapter currently configures it*. Used by the mothership's
  in-place repair flow when a stored `endpoint_url` is stale (port
  changed, hostname format changed, etc.) and we want to re-stamp
  without destroying + recreating the machine.

  The shape matches `create_machine/2`'s `:endpoint` return value so
  callers can feed it into the same `store_endpoint_url` path.
  """
  @callback endpoint_for(name :: name(), opts :: keyword()) ::
              {:ok, endpoint()} | {:error, term()}

  @doc """
  Endpoint for the brain's notes HTTP server (`packages/openclaw-to-gbrain-host/src/notes.ts`).
  Same shape as `endpoint_for/2` but pointed at the notes port the
  adapter publishes for this machine.

  Each adapter encapsulates its own port-mapping convention:
    * Fly: same host (`<app>.flycast`), port `18_790` (the in-container
      port the plugin's HTTP server binds on).
    * Docker dev: same loopback host, but the published host port
      differs from the gateway port (host-port-mapping convention).

  Surfaced as a separate callback so the protocol layer
  (`GBrain.OpenClaw.Notes`) doesn't have to know about adapter
  internals.
  """
  @callback notes_endpoint_for(name :: name(), opts :: keyword()) ::
              {:ok, endpoint()} | {:error, term()}

  @doc """
  Read-only deep-state probe of a machine. Returns a normalized
  snapshot the classifier in `GBrain.Harnesses.compute_health/1`
  consumes.

  Distinct from `get_status/2`, which returns just a state atom and
  is intended as a cheap liveness check; `inspect_machine/2` returns
  the rich blob you need to tell "running fine" apart from "in a
  crash loop" — same wire cost on Fly (one GET) but a different
  caller contract.

  Adapters MUST NOT mutate state in this callback. It exists for
  diagnostics; callers will hammer it on user-visible error paths.
  """
  @callback inspect_machine(machine_id(), opts :: keyword()) ::
              {:ok, machine_snapshot()} | {:error, term()}

  @callback exec(machine_id(), cmd :: [String.t()], opts :: keyword()) ::
              {:ok, String.t()} | {:error, term()}

  @typedoc """
  Result of the platform's own healthcheck for a machine — what
  Docker's HEALTHCHECK daemon or Fly's check engine reports.

    * `:healthy` — the platform's check passed within its retry budget.
    * `:unhealthy` — the platform's check has failed past its retry
      budget. Recovery actions are warranted.
    * `:starting` — within the platform's `--start-period` /
      `grace_period` for a freshly-booted machine. Don't treat as
      degraded; boot grace is invisible to hysteresis logic.
    * `:unknown` — no signal. Either the machine has no HEALTHCHECK
      directive (image-side bug — runtime images must declare one;
      see `docs/healthcheck.md`), the platform's API is unavailable,
      or this is a brand-new machine that hasn't been probed yet.
  """
  @type machine_health_status :: :healthy | :unhealthy | :starting | :unknown

  @doc """
  Read the platform's own healthcheck verdict for a machine. The
  platform (Docker daemon, Fly check engine) runs the actual probe
  on its own cadence; this callback just *reads* the most recent
  result.

  Each adapter implements it natively:

    * `Adapters.Docker` — parses `docker inspect`'s
      `.State.Health.Status` field.
    * `Adapters.Fly` — reads the `checks` array from the Machines API
      response.

  See `docs/healthcheck.md` for the full L1/L2 model.
  """
  @callback machine_health(machine_id(), opts :: keyword()) ::
              {:ok, machine_health_status()} | {:error, term()}

  @doc """
  List every app this adapter manages within its configured scope.
  Used by the drift janitor to reconcile control-plane DB state with
  the live platform.

  Adapters that don't have a meaningful "list of apps" concept (Docker
  for dev, Stub for tests) return `{:ok, []}` — drift becomes a no-op
  outside production targets.

  Each map should at minimum carry `"name"` (string app name).
  """
  @callback list_org_apps() :: {:ok, [map()]} | {:error, term()}

  @doc """
  Per-call opts the adapter wants threaded through every per-tenant
  call (`create_machine`, `destroy_machine`, `inspect_machine`, `exec`,
  …). Lets `GBrain.Harnesses` stay provider-neutral — it asks the adapter
  what to pass instead of importing Fly internals to compute it.

  Fly returns `[app_name: Safety.tenant_app_name!(harness_id)]`. Docker
  and Stub return `[]`. Callers pass the result through unchanged.
  """
  @callback per_call_opts(harness_id()) :: keyword()

  @typedoc """
  Result of `audit_drift/1`. `:not_applicable` for adapters that
  have no concept of "list of tenant apps" (Docker, Stub). Otherwise
  a classification of every live app in the adapter's scope:

    * `:orphans` — app exists on the platform but no `Brain` row
      claims it.
    * `:missing` — `Brain` row claims an app that doesn't exist on
      the platform.
    * `:unknown` — app belongs to the org but isn't ours
      (mothership, allowlisted operator workloads, or stranger).
  """
  @type drift :: %{
          orphans: [String.t()],
          missing: [%{name: String.t(), harness_id: integer() | nil}],
          unknown: [String.t()]
        }

  @doc """
  Reconcile the platform's view of tenant apps with the mothership's
  expected set. Fly does the real work; Docker/Stub return
  `{:ok, :not_applicable}` (drift is a fleet-wide concept).

  `known_harness_ids` is a list of every `brain.id` the mothership
  thinks should have a tenant app. The adapter is responsible for
  mapping those to platform names (Fly: `tenant_app_name!/1`).
  """
  @callback audit_drift([harness_id()]) ::
              {:ok, :not_applicable | drift()} | {:error, term()}

  @doc "Returns the configured adapter module."
  @spec adapter() :: module()
  def adapter do
    Application.fetch_env!(:gbrain, :machine_adapter)
  end
end
