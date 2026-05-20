defmodule Mix.Tasks.Gbrain.Harness.Provision do
  @moduledoc """
  Provision a comp harness without going through Stripe Checkout.

      EMAIL=brad@overton.xyz mix gbrain.harness.provision
      EMAIL=brad@overton.xyz NAME="research brain" mix gbrain.harness.provision
      EMAIL=brad@overton.xyz PLAN=bring-your-own-key mix gbrain.harness.provision
      ./gb production mix gbrain.harness.provision EMAIL=brad@overton.xyz

  Use to spin up internal-test brains in any environment (dev,
  staging, production) without exercising Stripe. The flow that
  this task replaces is:

  1. user signs up
  2. user picks a plan
  3. user pays via Stripe Checkout
  4. success redirect inserts the harness row + entitlement
  5. ProvisionHarness Oban job creates the machine + volume

  This task does steps 4 + 5 directly: finds or creates the user,
  finds or creates an org they admin, inserts a harness, stamps a
  comp entitlement (`stripe_subscription_id = nil`), and enqueues
  the provision job. The Oban job picks it up exactly as it would
  after a real Checkout.

  ## Env vars

    * `EMAIL` (required) — the user this harness will belong to. The
      user becomes the org's payor and admin. Created if missing.
    * `NAME` (optional) — display name for the harness. Defaults to
      `"<email-local-part>'s test brain"`.
    * `PLAN` (optional) — plan id (folder name under `priv/plans/`).
      Defaults to `"explorer"`. Common choices: `explorer`,
      `bring-your-own-key`.

  ## Notes

    * **Waitlist gate is bypassed.** This task inserts the harness
      row directly, side-stepping `Harnesses.create/3`'s waitlist
      check. That's the point.
    * **Plan is always `explorer` today.** `Harnesses.plan_for/1`
      is hardcoded to "explorer" in the current codebase, so the
      machine size is whatever the explorer plan specifies. When
      that becomes per-harness, this task can accept `PLAN=`.
    * **No Stripe customer is created.** The entitlement carries
      `nil` for `stripe_subscription_id`. The harness will work
      normally; it just has no billing attached.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  alias GBrain.Accounts
  alias GBrain.Harnesses
  alias GBrain.Harnesses.Harness
  alias GBrain.Orgs
  alias GBrain.Repo
  alias GBrain.Workers.ProvisionHarness

  @shortdoc "Provision a comp harness without going through Stripe"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    email = require_env!("EMAIL")
    user = Accounts.find_or_create_user_by_email!(email)
    Mix.shell().info("user: #{user.email} (id #{user.id})")

    org = ensure_org!(user)
    Mix.shell().info("org:  #{org.name} (id #{org.id})")

    name = System.get_env("NAME") || default_name(email)
    plan_id = System.get_env("PLAN") || "explorer"

    if is_nil(GBrain.Plans.get(plan_id)) do
      Mix.raise(
        "Unknown PLAN=#{plan_id}. Known: #{Enum.map_join(GBrain.Plans.all(), ", ", & &1.id)}"
      )
    end

    harness =
      case %{"org_id" => org.id, "name" => name}
           |> Harness.create_changeset()
           |> Repo.insert() do
        {:ok, h} -> h
        {:error, cs} -> Mix.raise("Harness insert failed: #{inspect(cs.errors)}")
      end

    Mix.shell().info("harness: #{harness.name} (id #{harness.id})")

    # Stamp the comp entitlement. `record_entitlement/3` also stamps
    # the inference attachment via `Inference.Keys.attach_for_plan/2`.
    case Harnesses.record_entitlement(harness, nil, plan_id) do
      {:ok, _ent} -> :ok
      {:error, cs} -> Mix.raise("Entitlement insert failed: #{inspect(cs.errors)}")
    end

    Mix.shell().info("entitlement: comp plan=#{plan_id} (no Stripe subscription)")

    case ProvisionHarness.enqueue(harness) do
      {:ok, %{id: job_id}} ->
        Mix.shell().info(
          IO.ANSI.green() <>
            "queued provision job ##{job_id} for harness #{harness.id}" <>
            IO.ANSI.reset()
        )

        Mix.shell().info("watch progress: mix gbrain.harness.info HARNESS=#{harness.id}")

      {:error, reason} ->
        Mix.raise("Failed to enqueue provision job: #{inspect(reason)}")
    end
  end

  # First org the user already admins, else a new one. Naming a fresh
  # org after the user's email local-part keeps the slug-free schema
  # readable in admin UIs without us having to invent a name field.
  defp ensure_org!(user) do
    case Orgs.list_for_user(user) do
      [%Orgs.Org{} = org | _] ->
        org

      [] ->
        org_name = default_org_name(user.email)

        case Orgs.create_with_owner(user, %{"name" => org_name}) do
          {:ok, org} -> org
          {:error, cs} -> Mix.raise("Org create failed: #{inspect(cs.errors)}")
        end
    end
  end

  defp default_name(email) do
    "#{local_part(email)}'s test brain"
  end

  defp default_org_name(email) do
    "#{local_part(email)}'s org"
  end

  defp local_part(email) do
    email |> String.split("@", parts: 2) |> List.first()
  end

  defp require_env!(name) do
    case System.get_env(name) do
      nil -> Mix.raise("Pass #{name}=<value> in the environment.")
      "" -> Mix.raise("Pass #{name}=<value> in the environment.")
      v -> v
    end
  end
end
