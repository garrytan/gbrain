defmodule GBrain.Harnesses.OpenClaw.Policy do
  @moduledoc """
  The openclaw runtime's tool-policy: what shape the mothership stamps
  into the runtime's config so the LLM can only invoke a deliberate
  set of tools.

  The actual write happens in `docker/runtimes/openclaw/entrypoint.sh`
  (jq, at container boot). This module is the **source of truth in
  Elixir**: the entrypoint and this module must stay in lockstep, and
  tests pin the equivalence.

  ## Posture

      sandbox.mode      = "off"   # outer Fly machine IS the sandbox.
                                  # openclaw's inner docker-backed
                                  # sandbox would need DinD; not worth
                                  # the complexity for V1.
      tools.profile     = "minimal"
      tools.alsoAllow   = [group:fs, group:web, group:runtime,
                            group:sessions, group:memory]
      tools.deny        = []      # populate as we find tools we want
                                  # explicitly off; start permissive.
      tools.elevated.enabled = false  # exec-from-sandbox escape hatch;
                                      # meaningless with sandbox off,
                                      # disable so an LLM can't try.

  ## Spike conclusion (alsoAllow across scopes, openclaw 2026.5.26)

  Verified by reading `src/agents/pi-tools.policy.ts`:

      const explicitProfileAlsoAllow =
        resolveExplicitProfileAlsoAllow(agentTools)
          ?? resolveExplicitProfileAlsoAllow(globalTools);

  **profileAlsoAllow OVERRIDES — does not merge — across scopes.**
  When an agent has its own `agents.list[N].tools.alsoAllow`, the
  global `tools.alsoAllow` is replaced (not unioned) for that agent's
  profile-stage filter.

  Implication for the issue's "tenant extends mothership baseline"
  design: works while the tenant has no per-agent `alsoAllow`. If the
  tenant adds one, the mothership group adds (`group:fs`, etc.) are
  lost at the profile stage — though `tools.allow` flows through as a
  separate pipeline step, so a tenant `tools.allow` won't have that
  problem. We accept this for V1 (no tenant currently sets per-agent
  alsoAllow); document the override in the brain-ops runbook so the
  next person hitting it has a quick reference.
  """

  # Keep this list in sync with the `tools.alsoAllow` value in
  # `docker/runtimes/openclaw/entrypoint.sh`. A test in
  # `test/gbrain/harnesses/open_claw/policy_test.exs` pins the
  # equivalence.
  @also_allow [
    "group:fs",
    "group:web",
    "group:runtime",
    "group:sessions",
    "group:memory"
  ]

  @doc "The tool-policy block the mothership stamps into openclaw.json."
  @spec mothership_tool_policy() :: map()
  def mothership_tool_policy do
    %{
      "profile" => "minimal",
      "alsoAllow" => @also_allow,
      "deny" => [],
      "elevated" => %{"enabled" => false}
    }
  end

  @doc "Sandbox posture (outer container IS our sandbox; inner sandbox off)."
  @spec sandbox_defaults() :: map()
  def sandbox_defaults, do: %{"mode" => "off"}

  @doc "Plain list of group adds; exposed so tests can pin the value."
  @spec also_allow() :: [String.t()]
  def also_allow, do: @also_allow
end
