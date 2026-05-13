defmodule GBrain.Wipe do
  @moduledoc """
  Bulk wipe of every brain + harness on the current target — and
  optionally orphan provider-side resources nothing in the DB claims.

  Lives in `lib/gbrain/` (not `lib/mix/tasks/`) so it ships in the
  release and can be invoked on staging/production via:

      ./gb staging mix gbrain.target.ssh staging -- bin/gbrain rpc 'GBrain.Wipe.run([])'

  The `mix gbrain.wipe` task is a thin wrapper around this module for
  dev use. Both surfaces share the same `run/1` entry point.

  Each row goes through the proper deletion path (`Memories.delete/2`,
  `Harnesses.delete/2`) so Stripe + compute + DB rows all get cleaned
  up. Failures on individual rows are logged and reported, but don't
  abort the wipe.
  """

  require Logger

  alias GBrain.{Harnesses, Machines, Memories}

  @typedoc "Per-row outcome — emitted to the caller's logger + summary."
  @type result ::
          {:brain | :harness, integer(), String.t(), :ok | {:error, term()}}

  @doc """
  Wipe every brain + harness for the current target.

  Opts:
    * `:reconcile` (default `false`) — after the brain/harness wipe,
      destroy provider-side resources nothing in the DB claims (Fly
      app orphans, Docker container orphans).
    * `:skip_stripe` (default `false`) — pass through to
      Memories.delete/Harnesses.delete; useful when subscriptions
      were already canceled out of band.
    * `:io` (default `&IO.puts/1`) — sink for human-readable progress
      lines. Mix task wires `Mix.shell/0` here; release/RPC use the
      default stdout. Pass `& :ok` to suppress.

  Returns `%{ok: count, failed: [{kind, id, name, reason}], reconcile:
  …}` so callers can render their own summary.
  """
  @spec run(opts :: keyword()) :: %{
          ok: non_neg_integer(),
          failed: [result()],
          reconcile: [{String.t(), :ok | {:error, term()}}]
        }
  def run(opts \\ []) do
    reconcile? = Keyword.get(opts, :reconcile, false)
    skip_stripe? = Keyword.get(opts, :skip_stripe, false)
    io = Keyword.get(opts, :io, &IO.puts/1)

    brains = Memories.list_all_with_runtime()
    harnesses = Harnesses.list_all_with_runtime()
    target = current_target()

    io.("Wipe plan (target=#{target}): brains=#{length(brains)} harnesses=#{length(harnesses)}")

    brain_results = Enum.map(brains, &wipe_brain(&1, skip_stripe?, io))
    harness_results = Enum.map(harnesses, &wipe_harness(&1, skip_stripe?, io))

    reconcile_results =
      if reconcile? do
        run_reconcile(io)
      else
        []
      end

    all = brain_results ++ harness_results
    ok = Enum.count(all, fn {_, _, _, r} -> r == :ok end)
    failed = Enum.filter(all, fn {_, _, _, r} -> r != :ok end)

    io.("Wipe summary: ok=#{ok} failed=#{length(failed)}")

    %{ok: ok, failed: failed, reconcile: reconcile_results}
  end

  # ── Per-row wipe ──────────────────────────────────────────────────

  defp wipe_brain(memory, skip_stripe?, io) do
    io.("  Destroying brain ##{memory.id} (#{memory.name})…")

    case Memories.delete(memory, cancel_subscription: not skip_stripe?) do
      :ok ->
        {:brain, memory.id, memory.name, :ok}

      {:error, reason} = err ->
        io.("    → failed: #{inspect(reason)}")
        Logger.warning("[wipe] brain ##{memory.id} delete failed: #{inspect(reason)}")
        {:brain, memory.id, memory.name, err}
    end
  end

  defp wipe_harness(harness, skip_stripe?, io) do
    io.("  Destroying harness ##{harness.id} (#{harness.name})…")

    case Harnesses.delete(harness, cancel_subscription: not skip_stripe?) do
      :ok ->
        {:harness, harness.id, harness.name, :ok}

      {:error, reason} = err ->
        io.("    → failed: #{inspect(reason)}")
        Logger.warning("[wipe] harness ##{harness.id} delete failed: #{inspect(reason)}")
        {:harness, harness.id, harness.name, err}
    end
  end

  # ── Reconcile ─────────────────────────────────────────────────────

  defp run_reconcile(io) do
    case Machines.reconcile_orphans() do
      {:ok, []} ->
        io.("Reconcile: no orphans.")
        []

      {:ok, results} ->
        io.("Reconciling #{length(results)} orphan(s):")

        Enum.each(results, fn
          {name, :ok} -> io.("  ✓ #{name}")
          {name, {:error, reason}} -> io.("  ✗ #{name}: #{inspect(reason)}")
        end)

        results

      {:error, reason} ->
        io.("Reconcile failed: #{inspect(reason)}")
        []
    end
  end

  defp current_target do
    Application.get_env(:gbrain, :target) || "dev"
  end
end
