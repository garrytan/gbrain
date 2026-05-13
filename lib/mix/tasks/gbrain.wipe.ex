defmodule Mix.Tasks.Gbrain.Wipe do
  @moduledoc """
  Wipe every brain + harness for the current target — cancels their
  Stripe subscriptions, destroys their compute (machines + volumes
  + per-tenant Fly apps), deletes their DB rows. Then optionally
  cleans up orphan provider-side resources nothing in the DB claims.

  Use this to reset dev or staging to a known-empty state. Refuses
  to run against production unless you explicitly pass `CONFIRM=yes`.

      # Dev (Docker): wipe every brain + harness on the local box.
      mix gbrain.wipe

      # Skip the interactive y/n prompt (for scripted runs).
      CONFIRM=yes mix gbrain.wipe

      # Also destroy orphan Fly apps / Docker containers that have
      # no DB row.
      mix gbrain.wipe --reconcile

  ## Wiping staging / production

  Mix tasks are stripped from prod releases. To wipe a deployed target,
  invoke the underlying `GBrain.Wipe.run/1` directly via the release's
  RPC:

      mix gbrain.target.ssh staging -- bin/gbrain rpc 'GBrain.Wipe.run(reconcile: true)'

  The same module powers both — same wipe semantics, same per-row
  outcome, no divergence between local + remote.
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
    count = length(brains) + length(harnesses)

    Mix.shell().info("")
    Mix.shell().info(IO.ANSI.bright() <> "Wipe plan (target=#{target})" <> IO.ANSI.reset())
    Mix.shell().info("  Brains:    #{length(brains)}")
    Mix.shell().info("  Harnesses: #{length(harnesses)}")

    if count == 0 and not reconcile? do
      Mix.shell().info(IO.ANSI.green() <> "\nNothing to wipe." <> IO.ANSI.reset())
    else
      confirm_or_abort!(target, count)

      shell = Mix.shell()

      result =
        GBrain.Wipe.run(
          reconcile: reconcile?,
          skip_stripe: skip_stripe?,
          io: fn line -> shell.info(line) end
        )

      print_summary(result)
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
            CONFIRM=yes mix gbrain.target.ssh production -- bin/gbrain rpc 'GBrain.Wipe.run([])'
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

          _ ->
            Mix.raise("Aborted (no stdin — pass CONFIRM=yes for non-interactive runs).")
        end
    end
  end

  # ── Summary ───────────────────────────────────────────────────────

  defp print_summary(%{ok: ok, failed: failed, reconcile: _}) do
    Mix.shell().info("")
    Mix.shell().info(IO.ANSI.bright() <> "Summary" <> IO.ANSI.reset())
    Mix.shell().info("  ok:     #{ok}")
    Mix.shell().info("  failed: #{length(failed)}")

    if failed != [] do
      Mix.shell().info(IO.ANSI.red() <> "\nFailures:" <> IO.ANSI.reset())

      for {kind, id, name, {:error, reason}} <- failed do
        Mix.shell().info("  #{kind} ##{id} (#{name}): #{inspect(reason)}")
      end
    end
  end

  defp current_target do
    Application.get_env(:gbrain, :target) || "dev"
  end
end
