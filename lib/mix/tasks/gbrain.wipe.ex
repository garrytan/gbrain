defmodule Mix.Tasks.Gbrain.Wipe do
  @moduledoc """
  Wipe every brain + harness for the current target — cancels their
  Stripe subscriptions, destroys their compute (machines + volumes
  + per-tenant Fly apps), deletes their DB rows. Then optionally
  cleans up orphan Fly apps that no DB row claims.

  Use this to reset dev or staging to a known-empty state. Refuses
  to run against production unless you explicitly pass
  `--target=production` (and even then, requires `CONFIRM=yes`).

      # Dev (Docker): wipe every brain + harness on the local box.
      mix gbrain.wipe

      # Staging (Fly): same, but against the per-tenant Fly apps.
      # ./gb loads the right Fly token + GBRAIN_TARGET.
      ./gb staging mix gbrain.wipe

      # Skip the interactive y/n prompt (for scripted runs).
      CONFIRM=yes mix gbrain.wipe

      # Also reconcile Fly: destroy gbrain-app-<id> apps the DB doesn't
      # know about (orphans from crashed provisions). Fly-only — no-op
      # on Docker.
      mix gbrain.wipe --reconcile

  Order of operations per row:
    1. Cancel Stripe subscription (silently OK if missing).
    2. Destroy compute (Fly app cascade / Docker container + volume).
    3. Delete DB row.

  Failures on individual rows are logged but don't abort the wipe;
  the task surfaces a per-row summary at the end.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Wipe every brain + harness for the current target"

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    target = current_target()
    reconcile? = "--reconcile" in args
    skip_stripe? = "--skip-stripe" in args

    brains = GBrain.Memories.list_all_with_runtime()
    harnesses = GBrain.Harnesses.list_all_with_runtime()

    Mix.shell().info("")
    Mix.shell().info(IO.ANSI.bright() <> "Wipe plan (target=#{target})" <> IO.ANSI.reset())
    Mix.shell().info("  Brains:    #{length(brains)}")
    Mix.shell().info("  Harnesses: #{length(harnesses)}")

    if reconcile?, do: print_drift_preview()

    if brains == [] and harnesses == [] and not reconcile? do
      Mix.shell().info(IO.ANSI.green() <> "\nNothing to wipe." <> IO.ANSI.reset())
    else
      confirm_or_abort!(target, length(brains) + length(harnesses))

      brain_results = Enum.map(brains, &wipe_brain(&1, skip_stripe?))
      harness_results = Enum.map(harnesses, &wipe_harness(&1, skip_stripe?))

      if reconcile?, do: reconcile_orphans()

      print_summary(brain_results, harness_results)
    end
  end

  # ── Per-row wipe ──────────────────────────────────────────────────

  defp wipe_brain(memory, skip_stripe?) do
    Mix.shell().info("  Destroying brain ##{memory.id} (#{memory.name})…")

    case GBrain.Memories.delete(memory, cancel_subscription: not skip_stripe?) do
      :ok ->
        {:brain, memory.id, memory.name, :ok}

      {:error, reason} ->
        Mix.shell().info(
          IO.ANSI.red() <>
            "    → failed: #{inspect(reason)}" <>
            IO.ANSI.reset()
        )

        {:brain, memory.id, memory.name, {:error, reason}}
    end
  end

  defp wipe_harness(harness, skip_stripe?) do
    Mix.shell().info("  Destroying harness ##{harness.id} (#{harness.name})…")

    case GBrain.Harnesses.delete(harness, cancel_subscription: not skip_stripe?) do
      :ok ->
        {:harness, harness.id, harness.name, :ok}

      {:error, reason} ->
        Mix.shell().info(
          IO.ANSI.red() <>
            "    → failed: #{inspect(reason)}" <>
            IO.ANSI.reset()
        )

        {:harness, harness.id, harness.name, {:error, reason}}
    end
  end

  # ── Reconcile: orphan Fly apps with no DB row ─────────────────────

  defp print_drift_preview do
    case GBrain.Machines.audit_drift() do
      {:ok, :not_applicable} ->
        :ok

      {:ok, %{orphans: orphans, missing: missing, unknown: unknown}} ->
        Mix.shell().info("")
        Mix.shell().info(IO.ANSI.bright() <> "  Reconcile preview" <> IO.ANSI.reset())
        Mix.shell().info("    orphan Fly apps (will destroy): #{length(orphans)}")

        for o <- orphans, do: Mix.shell().info("      #{o}")

        if missing != [],
          do: Mix.shell().info("    missing (DB rows, no Fly app): #{length(missing)}")

        if unknown != [], do: Mix.shell().info("    other apps in org: #{length(unknown)}")

      {:error, reason} ->
        Mix.shell().info(
          IO.ANSI.yellow() <>
            "  drift preview failed: #{inspect(reason)}" <>
            IO.ANSI.reset()
        )
    end
  end

  defp reconcile_orphans do
    case GBrain.Machines.reconcile_orphans() do
      {:ok, []} ->
        :ok

      {:ok, results} ->
        Mix.shell().info("")
        Mix.shell().info(IO.ANSI.bright() <> "Reconciling orphans…" <> IO.ANSI.reset())

        for {name, outcome} <- results do
          case outcome do
            :ok ->
              Mix.shell().info(
                "  " <> IO.ANSI.green() <> "✓ " <> IO.ANSI.reset() <> "destroyed #{name}"
              )

            {:error, reason} ->
              Mix.shell().info(
                "  " <>
                  IO.ANSI.red() <>
                  "✗ " <>
                  IO.ANSI.reset() <>
                  "#{name}: #{inspect(reason)}"
              )
          end
        end

      {:error, reason} ->
        Mix.shell().info(
          IO.ANSI.red() <>
            "  reconcile failed: #{inspect(reason)}" <>
            IO.ANSI.reset()
        )
    end
  end

  # ── Confirmation ──────────────────────────────────────────────────

  defp confirm_or_abort!("production", _count) do
    case System.get_env("CONFIRM") do
      "yes" ->
        Mix.shell().info(
          IO.ANSI.red() <>
            "⚠  PRODUCTION wipe confirmed via CONFIRM=yes — proceeding." <>
            IO.ANSI.reset()
        )

      _ ->
        Mix.raise("""
        Refusing to wipe PRODUCTION without CONFIRM=yes.
        If you really mean this, re-run as:
            CONFIRM=yes ./gb production mix gbrain.wipe
        """)
    end
  end

  defp confirm_or_abort!(target, count) do
    case System.get_env("CONFIRM") do
      "yes" ->
        :ok

      _ ->
        prompt =
          IO.ANSI.yellow() <>
            "\nAbout to destroy #{count} row(s) on target=#{target}. Proceed? [y/N] " <>
            IO.ANSI.reset()

        case Mix.shell().prompt(prompt) do
          str when is_binary(str) ->
            answer = str |> String.trim() |> String.downcase()
            if answer not in ~w(y yes), do: Mix.raise("Aborted.")

          # No stdin attached (CI, piped invocation, etc.). Fail closed.
          _ ->
            Mix.raise("Aborted (no stdin — pass CONFIRM=yes for non-interactive runs).")
        end
    end
  end

  # ── Summary ───────────────────────────────────────────────────────

  defp print_summary(brain_results, harness_results) do
    all = brain_results ++ harness_results
    ok = Enum.count(all, fn {_, _, _, r} -> r == :ok end)
    failed = Enum.count(all, fn {_, _, _, r} -> r != :ok end)

    Mix.shell().info("")
    Mix.shell().info(IO.ANSI.bright() <> "Summary" <> IO.ANSI.reset())
    Mix.shell().info("  ok:     #{ok}")
    Mix.shell().info("  failed: #{failed}")

    if failed > 0 do
      Mix.shell().info(IO.ANSI.red() <> "\nFailures:" <> IO.ANSI.reset())

      for {kind, id, name, {:error, reason}} <- all do
        Mix.shell().info("  #{kind} ##{id} (#{name}): #{inspect(reason)}")
      end
    end
  end

  defp current_target do
    Application.get_env(:gbrain, :target) || "dev"
  end
end
