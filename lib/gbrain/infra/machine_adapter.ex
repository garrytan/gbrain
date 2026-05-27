defmodule GBrain.Infra.MachineAdapter do
  @moduledoc """
  Behaviour every backend (Docker for dev, Fly for prod) implements.

  Thin wrapper over the underlying platform. No business logic here —
  orchestration lives behind the `GBrain.Machines` facade. Adapters
  take a string `name` for naming containers, machines, and volumes —
  derived by the caller from the unified `machines.id` integer.

  ## App scoping (Fly)

  Every Fly machine lives in its own app named `gbrain-app-<machine_id>`.
  `create_machine/2` creates the app inline (idempotent) and the
  machine in one operation. `destroy_machine/2` deletes the app, which
  cascades to the machine + volume.

  Callbacks that operate on an existing Fly resource (start, stop,
  destroy, get_status, machine_health, exec, endpoint) take the app
  name via `opts[:app_name]`. The `Machines` facade computes that for
  every machine via `Machines.adapter_opts_for/1`; adapter callers
  never see it.
  """

  @type name :: String.t()
  @type machine_id :: String.t()
  @type volume_id :: String.t()
  @type endpoint :: %{host: String.t(), port: non_neg_integer()}

  @typedoc """
  Free-form metadata applied to a created resource so we can later
  identify what the mothership owns (vs. unrelated containers/volumes
  on the same host) and which machine row a resource maps to.

  Adapters that don't have a native label concept may ignore this
  option, but Docker and Fly both do.
  """
  @type labels :: [{String.t() | atom(), String.t() | atom()}]

  @callback create_volume(name :: name(), opts :: keyword()) ::
              {:ok, %{id: volume_id()}} | {:error, term()}

  @callback destroy_volume(volume_id(), opts :: keyword()) :: :ok | {:error, term()}

  @typedoc """
  Result of a successful `create_machine/2`. `:image_ref` is optional
  and, when present, carries the platform's resolved content-addressed
  image string (e.g. `registry.fly.io/runtime:latest@sha256:abc…` on
  Fly) — what the platform *actually* pulled, not the tag we asked
  for. Adapters that don't surface a digest at create time may omit
  it; the Machines facade falls back to the requested image string.
  """
  @type create_result :: %{
          required(:id) => machine_id(),
          required(:endpoint) => endpoint(),
          optional(:image_ref) => String.t() | nil
        }

  @typedoc """
  Platform-agnostic shape returned by `update_volume/2`.

    * `:retention_days` — the daily-snapshot retention window after
      the update (integer days, or `nil` if the adapter has no
      snapshot concept — Docker for dev).
  """
  @type volume_state :: %{
          required(:id) => volume_id(),
          required(:retention_days) => non_neg_integer() | nil
        }

  @doc """
  Mutate a volume's snapshot policy (and any future volume-level
  knobs we surface). Today the only supported attr is
  `:snapshot_retention` — integer days; `0` disables daily
  snapshots, positive values turn them on with that retention
  window.

  Idempotent by contract: callers (the fleet-wide snapshot enabler)
  re-run this every operator cycle. Adapters should treat an update
  that doesn't change the underlying state as success.

  Adapters that have no snapshot concept (Docker dev, Stub)
  return `{:ok, %{id: volume_id, retention_days: nil}}` — the
  fleet task treats that as "no work to do here," same shape as
  a successful Fly update.
  """
  @callback update_volume(volume_id(), opts :: keyword()) ::
              {:ok, volume_state()} | {:error, term()}

  @doc """
  Default daily-snapshot retention window (days) the adapter wants
  applied to a freshly-created volume.

  Surfaces a single number that both the call-site default in
  `create_volume/2` and the fleet-wide back-fill
  (`Fleet.Snapshots`) read, so the runbook value and the runtime
  value can't drift. Adapters with no snapshot concept (Docker
  dev, Stub) return `nil`.
  """
  @callback default_snapshot_retention_days() :: pos_integer() | nil

  @callback create_machine(name :: name(), opts :: keyword()) ::
              {:ok, create_result()} | {:error, term()}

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
          optional(:image_digest) => String.t() | nil,
          optional(:exit_code) => integer() | nil,
          optional(:oom_killed) => boolean()
        }

  @doc """
  Resolve a machine + internal port to a reachable `{host, port}`
  for the mothership. The single network primitive every adapter
  implements; the `Machines` facade wraps this so application
  contexts never see it.

  Same calling convention as the (deprecated) `endpoint_for/2`:
  `name` is the adapter-side container/machine name string the
  caller derives from `Machines.adapter_name/1`; `opts` carries
  adapter-specific routing info (e.g., `:app_name` for Fly).
  Application contexts never construct either — the `Machines`
  facade computes them from the row and passes them through.

  - **Fly:** returns `%{host: "<app>.flycast", port: port}` where
    `<app>` is `opts[:app_name]`.
  - **Docker:** returns `%{host: "127.0.0.1", port: published_host_port}`
    via the adapter's hash-based per-(name, internal-port) scheme.
  - **Stub:** returns canonical `localhost` + encoded port.

  Replaces `endpoint_for/2` + `notes_endpoint_for/2` (deprecated;
  removed in Phase 3 of the Machines-as-facade refactor).
  """
  @callback endpoint(name :: name(), opts :: keyword(), port :: non_neg_integer()) ::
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
  Ask the platform which machine is currently attached to a given
  volume. Used by the FK-reconciliation path when the mothership's
  stored `external_id` may have drifted (machine destroyed and
  recreated under the same volume — common after operator action or
  Fly-side hardware migration).

  The volume → machine attachment is 1:1 by platform contract, so a
  scalar answer is well-defined.

    * `{:ok, machine_id}` — volume is attached to `machine_id`.
    * `{:ok, :orphan}` — volume exists, no machine attached.
    * `{:error, :not_supported}` — adapter has no rotating-id concept
      (Docker for dev keeps stable container IDs; Stub for tests).
      Callers treat as "nothing to reconcile here."
    * `{:error, :volume_gone}` — volume itself has been destroyed.
    * `{:error, reason}` — transport / API failure.

  `opts` is the adapter's standard tenant-scoping (e.g. Fly takes
  `app_name`).
  """
  @callback find_machine_for_volume(volume_id :: String.t(), opts :: keyword()) ::
              {:ok, String.t() | :orphan}
              | {:error, :not_supported | :volume_gone | term()}

  @typedoc """
  Result of `audit_drift/1`. `:not_applicable` for adapters that
  have no concept of "list of org apps" (Docker, Stub). Otherwise a
  list of every machine on the shared tenant app, classified
  against the mothership's known machine ids:

    * `:orphans` — Fly machine names that match the
      `gbrain-machine-<id>` pattern but no `machines.id` row claims them.
    * `:missing` — known machine id that doesn't exist on Fly.
    * `:unknown` — apps in the org that aren't mothership / shared-tenant
      / allowlisted.
  """
  @type drift :: %{
          orphans: [String.t()],
          missing: [%{name: String.t(), machine_id: integer() | nil}],
          unknown: [String.t()]
        }

  @doc """
  Reconcile the platform's view of resources with the mothership's
  expected set. Fly does the real work; Docker/Stub return
  `{:ok, :not_applicable}`.

  `known_machine_ids` is a list of every `machines.id` the mothership
  thinks should have a Fly machine on the shared tenant app.
  """
  @callback audit_drift([integer()]) ::
              {:ok, :not_applicable | drift()} | {:error, term()}

  @doc "Returns the configured adapter module."
  @spec adapter() :: module()
  def adapter do
    Application.fetch_env!(:gbrain, :machine_adapter)
  end
end
