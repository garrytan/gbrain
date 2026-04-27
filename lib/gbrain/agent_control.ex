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
  `<agent>_credentials` table, and a new `<Agent>.WSClient` (or
  `RPCClient`, or whatever shape the agent's native protocol takes).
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
  def client_for(:openclaw), do: GBrain.OpenClaw.WSClient

  @doc """
  Returns the agent-specific credentials row for a brain (or nil if
  none has been provisioned yet). The row's `auth_token` is
  Cloak-decrypted on read; callers can use it directly.
  """
  @spec credentials_for(Brain.t()) :: struct() | nil
  def credentials_for(%Brain{agent: :openclaw, id: brain_id}) do
    Repo.get_by(OpenClawCredential, brain_id: brain_id)
  end
end
