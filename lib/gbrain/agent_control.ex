defmodule GBrain.AgentControl do
  @moduledoc """
  Dispatcher between a harness's `agent` enum and the agent-specific
  modules that talk to it (protocol client + credential store).

  Every harness at any moment is one `(adapter, agent)` combo on two
  orthogonal axes (see `docs/architecture.md → "Two axes"`).
  Connecting uses the **adapter's** URL string (`machine.endpoint_url`).
  Operating uses the **agent's** protocol client. This module is the
  only place that maps `harness.agent` → "which client module."

  Today there is one agent (`:openclaw`) and one client. When a second
  agent lands (e.g. `:hermes`), it gets a new clause here, a new
  `<agent>_credentials` table, and a new client module (`OpenclawGateway`,
  `HermesClient`, or whatever shape the agent's native protocol takes).
  Adding the agent is **purely additive** — no refactor of callers.

  Callers go through `client_for/1` and `credentials_for/1`; they do
  not pattern-match on `harness.agent` themselves. That keeps the
  agent-axis abstraction one function call wide.
  """

  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.OpenClaw.Credential, as: OpenClawCredential
  alias GBrain.Repo

  @doc """
  Returns the protocol-client module for a brain's agent. Add a clause
  here when adding a new agent.
  """
  @spec client_for(Harness.t() | atom()) :: module()
  def client_for(%Harness{agent: agent}), do: client_for(agent)

  def client_for(:openclaw),
    do: Application.get_env(:gbrain, :openclaw_ws_client_module, OpenclawGateway)

  @doc """
  Returns the agent-specific credentials row for a brain (or nil if
  none has been provisioned yet). The row's `auth_token` is
  Cloak-decrypted on read; callers can use it directly.
  """
  @spec credentials_for(Harness.t()) :: struct() | nil
  def credentials_for(%Harness{agent: :openclaw, id: harness_id}) do
    Repo.get_by(OpenClawCredential, harness_id: harness_id)
  end

  @doc """
  Convenience: the brain's per-agent shared-secret (for HMAC-signing
  plugin calls, JWT minting, etc). Wraps `credentials_for/1` with the
  common error tuple. Lives here, not on `Harnesses`, so the OpenClaw
  subsystem can mint JWTs without forming a back-edge into the
  context.
  """
  @spec auth_token(Harness.t()) :: {:ok, String.t()} | {:error, :no_credentials}
  def auth_token(%Harness{} = harness) do
    case credentials_for(harness) do
      nil -> {:error, :no_credentials}
      %{auth_token: token} -> {:ok, token}
    end
  end

  @doc """
  Drive the brain's first-connect pairing in-band so that by the time
  this returns, mothership-side code can talk to the agent without any
  manual approval step. Idempotent — already-paired brains take a
  single round-trip and return :ok.

  Different agents may need different bootstrap dances; this is the
  one function that hides that. For openclaw it's the WS handshake +
  approve loop in `GBrain.Harnesses.OpenClaw.Pairing`.

  The implementation module is pluggable per-agent via app config —
  test config overrides openclaw to a no-op so the test suite doesn't
  open real WS connections to the Stub adapter (there's nothing
  listening). Production-like envs use the real `OpenClaw.Pairing`.
  """
  @spec ensure_paired(Harness.t(), keyword()) :: :ok | {:error, term()}
  def ensure_paired(%Harness{agent: :openclaw} = harness, opts \\ []) do
    pairing_module(:openclaw).ensure_paired(harness, opts)
  end

  defp pairing_module(:openclaw),
    do: Application.get_env(:gbrain, :openclaw_pairing_module, GBrain.Harnesses.OpenClaw.Pairing)
end
