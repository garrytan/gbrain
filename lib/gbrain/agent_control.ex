defmodule GBrain.AgentControl do
  @moduledoc """
  Dispatcher between a brain's `agent` enum and the agent-specific
  modules that talk to it (protocol client + credential store).

  Every brain at any moment is one `(adapter, agent)` combo on two
  orthogonal axes (see `docs/architecture.md → "Two axes"`).
  Connecting uses the **adapter's** URL string (`machine.endpoint_url`).
  Operating uses the **agent's** protocol client. This module is the
  only place that maps `brain.agent` → "which client module."

  Today there is one agent (`:openclaw`) and one client. When a second
  agent lands (e.g. `:hermes`), it gets a new clause here, a new
  `<agent>_credentials` table, and a new client module (`OpenclawGateway`,
  `HermesClient`, or whatever shape the agent's native protocol takes).
  Adding the agent is **purely additive** — no refactor of callers.

  Callers go through `client_for/1` and `credentials_for/1`; they do
  not pattern-match on `brain.agent` themselves. That keeps the
  agent-axis abstraction one function call wide.
  """

  alias GBrain.Brains.Brain
  alias GBrain.OpenClaw.Credential, as: OpenClawCredential
  alias GBrain.Repo

  @doc """
  Returns the protocol-client module for a brain's agent. Add a clause
  here when adding a new agent.
  """
  @spec client_for(Brain.t() | atom()) :: module()
  def client_for(%Brain{agent: agent}), do: client_for(agent)

  def client_for(:openclaw),
    do: Application.get_env(:gbrain, :openclaw_ws_client_module, OpenclawGateway)

  @doc """
  Returns the agent-specific credentials row for a brain (or nil if
  none has been provisioned yet). The row's `auth_token` is
  Cloak-decrypted on read; callers can use it directly.
  """
  @spec credentials_for(Brain.t()) :: struct() | nil
  def credentials_for(%Brain{agent: :openclaw, id: brain_id}) do
    Repo.get_by(OpenClawCredential, brain_id: brain_id)
  end

  @doc """
  Drive the brain's first-connect pairing in-band so that by the time
  this returns, mothership-side code can talk to the agent without any
  manual approval step. Idempotent — already-paired brains take a
  single round-trip and return :ok.

  Different agents may need different bootstrap dances; this is the
  one function that hides that. For openclaw it's the WS handshake +
  approve loop in `GBrain.OpenClaw.Pairing`.

  The implementation module is pluggable per-agent via app config —
  test config overrides openclaw to a no-op so the test suite doesn't
  open real WS connections to the Stub adapter (there's nothing
  listening). Production-like envs use the real `OpenClaw.Pairing`.
  """
  @spec ensure_paired(Brain.t(), keyword()) :: :ok | {:error, term()}
  def ensure_paired(%Brain{agent: :openclaw} = brain, opts \\ []) do
    pairing_module(:openclaw).ensure_paired(brain, opts)
  end

  defp pairing_module(:openclaw),
    do: Application.get_env(:gbrain, :openclaw_pairing_module, GBrain.OpenClaw.Pairing)

  @doc """
  Lifecycle hook fired by `Brains.broadcast_status/2` after every
  status transition. Lets the per-agent module react — for openclaw,
  starting/stopping the `SessionSubscriber` so agent events flow into
  the chat stream while the brain is reachable, and stop the moment
  it isn't.

  Idempotent. Always returns `:ok` — failure to start/stop a
  subscriber must never break the broader status-broadcast flow.

  The implementation module is pluggable per-agent via app config —
  test config swaps openclaw to a no-op so the test suite doesn't
  spawn subscribers under sandbox-owned processes.
  """
  @spec on_status(Brain.t(), atom()) :: :ok
  def on_status(%Brain{agent: :openclaw} = brain, status) do
    lifecycle_module(:openclaw).on_status(brain, status)
  end

  def on_status(_brain, _status), do: :ok

  defp lifecycle_module(:openclaw),
    do: Application.get_env(:gbrain, :openclaw_lifecycle_module, GBrain.OpenClaw)
end
