defmodule Mix.Tasks.Gbrain.Attachments.Backfill do
  @moduledoc """
  Backfill inference attachments onto existing harnesses.

      mix gbrain.attachments.backfill          # dry-run
      mix gbrain.attachments.backfill --apply  # write

  Per docs/plans/explicit-inference-attachments.md: every brain has
  an explicit attachment row pointing at a real key (customer or
  platform). The proxy refuses unattached brains with 402. This task
  walks every harness and inserts the right row when missing.

  Rules per provider:

    * Harness already has an attachment row → leave alone.
    * Plan is BYOK + org has a customer key → insert customer attachment.
    * Plan is BYOK + no customer key → insert NOTHING (workspace will
      redirect to /setup-key when the customer visits).
    * Any other plan → insert platform attachment (points at the
      seeded platform row).

  Idempotent. Re-running is safe. Per-harness output so you can diff
  a dry-run vs an apply.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Insert inference attachment rows for harnesses that don't have them"

  @switches [apply: :boolean]
  @default_plan_id "explorer"

  alias GBrain.Harnesses.{Entitlement, Harness}
  alias GBrain.Inference
  alias GBrain.Repo

  @impl Mix.Task
  def run(args) do
    {opts, _} = OptionParser.parse!(args, strict: @switches)
    apply? = Keyword.get(opts, :apply, false)

    Mix.Task.run("app.start")

    harnesses = Repo.all(Harness)

    Mix.shell().info(
      "[backfill] #{length(harnesses)} harnesses" <>
        if(apply?, do: " — APPLYING", else: " — dry-run")
    )

    {touched, skipped} = process_all(harnesses, apply?)

    Mix.shell().info("[backfill] done — touched=#{touched} already_attached=#{skipped}")
  end

  defp process_all(harnesses, apply?) do
    Enum.reduce(harnesses, {0, 0}, fn h, {touched, skipped} ->
      case process(h, apply?) do
        :touched -> {touched + 1, skipped}
        :skip -> {touched, skipped + 1}
      end
    end)
  end

  defp process(%Harness{} = h, apply?) do
    plan = plan_for(h)

    cond do
      attached_both_providers?(h.id) ->
        :skip

      is_nil(plan) ->
        Mix.shell().info("[skip] harness=#{h.id}: no plan resolvable")
        :skip

      true ->
        Mix.shell().info("[touch] harness=#{h.id} plan=#{plan.id} → attach_for_plan")

        if apply? do
          :ok = Inference.Keys.attach_for_plan(h, plan)
        end

        :touched
    end
  end

  defp attached_both_providers?(harness_id) do
    not is_nil(Inference.Keys.resolve_attachment(harness_id, :anthropic)) and
      not is_nil(Inference.Keys.resolve_attachment(harness_id, :openai))
  end

  @doc "Resolve a harness's plan via its entitlement, falling back to Explorer."
  def plan_for(%Harness{id: id}) do
    plan_id =
      case Repo.get_by(Entitlement, harness_id: id) do
        %Entitlement{plan_id: plan_id} when is_binary(plan_id) and plan_id != "" -> plan_id
        _ -> @default_plan_id
      end

    GBrain.Plans.get(plan_id)
  end
end
