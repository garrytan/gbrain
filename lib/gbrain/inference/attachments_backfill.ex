defmodule GBrain.Inference.AttachmentsBackfill do
  @moduledoc """
  Core logic for `mix gbrain.attachments.backfill` and the release
  callable `GBrain.Release.backfill_attachments/1`.

  Walks every harness and stamps the right inference attachment via
  `Inference.Keys.attach_for_plan/2` when one is missing. Idempotent.

  See docs/plans/explicit-inference-attachments.md.
  """

  alias GBrain.Harnesses.{Entitlement, Harness}
  alias GBrain.Inference
  alias GBrain.Repo

  @default_plan_id "explorer"

  @doc """
  Run the backfill. `apply?: true` writes; `apply?: false` is dry-run.
  `io` is the function used to emit output (defaults to `IO.puts/1`
  so it works in releases).

  Returns `{touched, skipped}` — the count of harnesses that needed
  (or would need, in dry-run) an attachment stamp and those that
  already had one.
  """
  @spec run(keyword()) :: {non_neg_integer(), non_neg_integer()}
  def run(opts \\ []) do
    apply? = Keyword.get(opts, :apply, false)
    io = Keyword.get(opts, :io, &IO.puts/1)

    harnesses = Repo.all(Harness)

    io.(
      "[backfill] #{length(harnesses)} harnesses" <>
        if(apply?, do: " — APPLYING", else: " — dry-run")
    )

    {touched, skipped} =
      Enum.reduce(harnesses, {0, 0}, fn h, {touched, skipped} ->
        case process(h, apply?, io) do
          :touched -> {touched + 1, skipped}
          :skip -> {touched, skipped + 1}
        end
      end)

    io.("[backfill] done — touched=#{touched} already_attached=#{skipped}")

    {touched, skipped}
  end

  defp process(%Harness{} = h, apply?, io) do
    plan = plan_for(h)

    cond do
      attached_both_providers?(h.id) ->
        :skip

      is_nil(plan) ->
        io.("[skip] harness=#{h.id}: no plan resolvable")
        :skip

      true ->
        io.("[touch] harness=#{h.id} plan=#{plan.id} → attach_for_plan")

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
