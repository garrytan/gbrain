defmodule GBrain.HarnessControl.Authorization do
  @moduledoc """
  Single source of truth for the actor → operation → permitted? policy
  for the harness-control surface. See `docs/harness-control.md`.

  Capability modules call `authorize/3` as the first step in every
  public function. Default-deny — anything not explicitly allowed is
  refused.

  Actor values:

      :plugin                — trusted code inside the harness container
      :agent                 — calls coming via claw's MCP host (the LLM)
      {:user, %User{}}       — a human acting through LiveView
      :system                — mothership-internal code (LV handlers,
                               Oban jobs, webhooks)

  Adding a new capability means adding a new section here, not
  decentralizing the policy.
  """

  alias GBrain.Accounts.User
  alias GBrain.Harnesses.Harness

  @type actor :: :plugin | :agent | :system | {:user, User.t()}
  @type operation :: atom()
  @type result :: :ok | {:error, :forbidden} | {:error, :requires_approval}

  @spec authorize(actor(), operation(), Harness.t() | nil) :: result()
  def authorize(actor, operation, harness \\ nil)

  # ── Approvals ───────────────────────────────────────────────────

  # Anyone can request an approval. The semantics differ — a plugin
  # request is enforced (hard gate); an agent request is voluntary;
  # a user request lets a human ask the org for input.
  def authorize(:plugin, :approval_request, _), do: :ok
  def authorize(:agent, :approval_request, _), do: :ok
  def authorize({:user, _}, :approval_request, _), do: :ok
  def authorize(:system, :approval_request, _), do: :ok

  # Only humans (and internal callers acting on a human's behalf) can
  # resolve. The harness-side actors can never self-approve.
  def authorize(:plugin, :approval_resolve, _), do: {:error, :forbidden}
  def authorize(:agent, :approval_resolve, _), do: {:error, :forbidden}
  def authorize({:user, _}, :approval_resolve, _), do: :ok
  def authorize(:system, :approval_resolve, _), do: :ok

  # Awaiting is plumbing — it doesn't change state, just blocks for it.
  # Allowed for any caller that could have requested.
  def authorize(_, :approval_await, _), do: :ok

  # ── Security audit ──────────────────────────────────────────────

  # Boot-time security audit recording is system-only. The agent
  # inside the harness must not be able to forge findings.
  def authorize(:system, :security_audit_record, _), do: :ok
  def authorize(:plugin, :security_audit_record, _), do: {:error, :forbidden}
  def authorize(:agent, :security_audit_record, _), do: {:error, :forbidden}
  def authorize({:user, _}, :security_audit_record, _), do: {:error, :forbidden}

  # ── Default deny ────────────────────────────────────────────────

  def authorize(_actor, _operation, _harness), do: {:error, :forbidden}
end
