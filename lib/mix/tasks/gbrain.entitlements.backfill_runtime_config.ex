defmodule Mix.Tasks.Gbrain.Entitlements.BackfillRuntimeConfig do
  @moduledoc """
  Backfill `docker_image / fly_size / memory_mb / volume_gb` onto
  existing `harness_entitlements` rows by reading each entitlement's
  `plan_id` and looking up the plan file's frontmatter.

      mix gbrain.entitlements.backfill_runtime_config         # dry-run
      mix gbrain.entitlements.backfill_runtime_config --apply # write changes

  Idempotent: only writes columns that are currently nil. Already-
  stamped rows pass through untouched.

  Legacy entitlements with `plan_id: nil` (rows that pre-date the
  column) fall back to the default plan (`"explorer"`, matching the
  resolver in `Harnesses.resolve_plan_for_harness/1`).

  This is the Phase-2 step of decoupling brain runtime config from
  plan files — see docs/plans/decouple-brain-config-from-plans.md.
  Run on staging first to verify, then production.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Backfill runtime-config columns onto existing entitlements"

  @switches [apply: :boolean]
  @default_plan_id "explorer"

  @impl Mix.Task
  def run(args) do
    {opts, _} = OptionParser.parse!(args, strict: @switches)
    apply? = Keyword.get(opts, :apply, false)

    Mix.Task.run("app.start")

    entitlements = GBrain.Repo.all(GBrain.Harnesses.Entitlement)

    Mix.shell().info(
      "[backfill] #{length(entitlements)} entitlements" <>
        if(apply?, do: " — APPLYING", else: " — dry-run")
    )

    {touched, skipped} = Enum.split_with(entitlements, &needs_backfill?/1)

    Enum.each(touched, fn ent ->
      plan_id = ent.plan_id || @default_plan_id
      plan = GBrain.Plans.get(plan_id)

      cond do
        is_nil(plan) ->
          Mix.shell().info(
            "[skip] ent #{ent.id} harness=#{ent.harness_id}: plan #{inspect(plan_id)} not found"
          )

        true ->
          fill = fill_for(ent, plan)
          Mix.shell().info("[touch] ent #{ent.id} harness=#{ent.harness_id} → #{inspect(fill)}")

          if apply? do
            case ent
                 |> GBrain.Harnesses.Entitlement.update_changeset(fill)
                 |> GBrain.Repo.update() do
              {:ok, _} ->
                :ok

              {:error, cs} ->
                Mix.shell().error("[error] ent #{ent.id}: #{inspect(cs.errors)}")
            end
          end
      end
    end)

    Mix.shell().info(
      "[backfill] done — touched=#{length(touched)} already_filled=#{length(skipped)}"
    )
  end

  # Public for tests. An entitlement needs backfill if any of the
  # runtime-config columns is still nil, OR if it has a Stripe sub
  # but a nil `plan_id` / `allowance_cents` — the legacy shape that
  # hid Brad's "Company Brain" (ent 1) from the MRR query on prod.
  @doc false
  def needs_backfill?(%GBrain.Harnesses.Entitlement{} = ent) do
    runtime_missing?(ent) or paid_legacy?(ent)
  end

  defp runtime_missing?(ent) do
    is_nil(ent.docker_image) or
      is_nil(ent.fly_size) or
      is_nil(ent.memory_mb) or
      is_nil(ent.volume_gb)
  end

  # A "paid legacy" entitlement: has a Stripe subscription but is
  # missing the plan-derived state (`plan_id` and/or `allowance_cents`).
  # Pre-dates the `plan_id` column. Invisible to the MRR query and to
  # the period-mint flow until fixed.
  defp paid_legacy?(%{stripe_subscription_id: sub} = ent) when is_binary(sub) and sub != "" do
    is_nil(ent.plan_id) or is_nil(ent.allowance_cents)
  end

  defp paid_legacy?(_), do: false

  # Public for tests. Returns a partial attrs map containing only the
  # fields that are currently nil on the entitlement and have a non-nil
  # value in the plan. Never overwrites a stamped column.
  #
  # `docker_image` goes through `Plans.docker_image/1` so the
  # `:runtime_image_overrides` env-mapping is applied — without that,
  # an entitlement on production gets stamped with the raw plan-file
  # image (e.g. `gbrain-runtime-openclaw:latest`) while the machine
  # row carries the resolved string (`gbrain-runtime-openclaw-prod:latest`),
  # and drift detection reports phantom mismatch on every brain.
  #
  # `plan_id` and `allowance_cents` are filled if they're nil — for
  # entitlements that pre-date those columns. The default plan is
  # "explorer" (matching the resolver in
  # `Harnesses.resolve_plan_for_harness/1`).
  @doc false
  def fill_for(%GBrain.Harnesses.Entitlement{} = ent, plan) do
    candidates = %{
      plan_id: plan.id,
      allowance_cents: get_in(plan, [Access.key(:inference), Access.key(:allowance_cents)]),
      docker_image: resolved_image(plan),
      fly_size: get_in(plan, [Access.key(:fly), Access.key(:size)]),
      memory_mb: get_in(plan, [Access.key(:fly), Access.key(:memory_mb)]),
      volume_gb: get_in(plan, [Access.key(:fly), Access.key(:volume_gb)])
    }

    candidates
    |> Enum.filter(fn {k, v} -> not is_nil(v) and is_nil(Map.get(ent, k)) end)
    |> Map.new()
  end

  defp resolved_image(%{docker: %{image: image}}) when is_binary(image) do
    GBrain.Plans.docker_image(%{docker: %{image: image}})
  end

  defp resolved_image(_), do: nil
end
