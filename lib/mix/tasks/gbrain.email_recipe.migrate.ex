defmodule Mix.Tasks.Gbrain.EmailRecipe.Migrate do
  @moduledoc """
  Migrate brains running the supervisord-based email-ingest loop to
  the new `openclaw cron`-based path.

      mix gbrain.email_recipe.migrate            # dry-run (default)
      mix gbrain.email_recipe.migrate --apply    # execute changes

  Walks every brain in the database. For each one with a running
  machine:

    1. Check whether `/data/supervisord.d/email-ingest.conf` exists.
       If not, skip — brain isn't running the old recipe.
    2. Read the file to recover the configured `INTERVAL_S` (the
       interval the agent registered when the user installed the
       recipe, default 1800s = 30 min).
    3. Convert that interval to an `openclaw cron` schedule
       expression.
    4. Write the new `/data/bin/email-ingest-run.sh` runner (the cron
       entrypoint shape the migrated recipe uses).
    5. Register `openclaw cron add email-ingest …` with the converted
       schedule.
    6. Stop and remove the old supervisord program
       (`supervisorctl stop email-ingest-loop` + delete
       `/data/supervisord.d/email-ingest.conf`).

  **Dry-run by default.** Without `--apply`, the task prints what it
  WOULD do for each brain without touching any volume. Re-run with
  `--apply` to execute.

  Idempotent: if a brain already has an `email-ingest` openclaw cron
  job and no supervisord conf, it's reported as `already migrated`
  and skipped.

  Returns a non-zero exit code if any brain fails to migrate when
  `--apply` is passed — the caller (humans + CI) can detect partial
  failures instead of having them buried in stdout.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Harness
  alias GBrain.Repo

  @shortdoc "Migrate email-to-brain installs from supervisord to openclaw cron"

  @old_conf "/data/supervisord.d/email-ingest.conf"
  @old_program "email-ingest-loop"
  @new_runner "/data/bin/email-ingest-run.sh"
  @new_cron_job "email-ingest"

  @impl Mix.Task
  def run(args) do
    {opts, _, _} = OptionParser.parse(args, strict: [apply: :boolean])
    apply? = Keyword.get(opts, :apply, false)

    Mix.Task.run("app.start")

    mode = if apply?, do: "APPLY", else: "DRY-RUN (default)"
    Mix.shell().info([:bright, "[email_recipe.migrate] mode = #{mode}", :reset])
    Mix.shell().info("")

    {ok, skipped, failed} =
      Harness
      |> Repo.all()
      |> Enum.reduce({[], [], []}, fn harness, {ok, skipped, failed} ->
        case migrate_harness(harness, apply?) do
          {:ok, summary} -> {[{harness, summary} | ok], skipped, failed}
          {:skip, reason} -> {ok, [{harness, reason} | skipped], failed}
          {:error, reason} -> {ok, skipped, [{harness, reason} | failed]}
        end
      end)

    Mix.shell().info("")
    Mix.shell().info([:bright, "Summary:", :reset])
    Mix.shell().info("  migrated: #{length(ok)}")
    Mix.shell().info("  skipped:  #{length(skipped)}")
    Mix.shell().info("  failed:   #{length(failed)}")

    if failed != [] do
      Mix.shell().info("")
      Mix.shell().info([:red, "Failed brains:", :reset])

      Enum.each(failed, fn {harness, reason} ->
        Mix.shell().info("  harness ##{harness.id} (#{harness.name}): #{inspect(reason)}")
      end)

      exit({:shutdown, 1})
    end

    if not apply? do
      Mix.shell().info("")

      Mix.shell().info([
        :yellow,
        "Dry-run complete. Re-run with --apply to execute.",
        :reset
      ])
    end
  end

  # ── Per-brain migration ────────────────────────────────────────

  defp migrate_harness(%Harness{} = harness, apply?) do
    Mix.shell().info("harness ##{harness.id} (#{harness.name}):")

    with {:ok, _machine} <- ensure_running(harness),
         {:ok, :present} <- check_old_conf(harness),
         {:ok, interval_s} <- read_interval(harness),
         schedule = interval_to_cron(interval_s),
         :ok <- maybe_check_already_migrated(harness),
         :ok <- maybe_apply(harness, schedule, apply?) do
      Mix.shell().info(
        "  → #{if apply?, do: "MIGRATED", else: "would migrate"} (interval #{interval_s}s → cron #{inspect(schedule)})"
      )

      {:ok, %{interval_s: interval_s, schedule: schedule, applied: apply?}}
    else
      {:skip, reason} ->
        Mix.shell().info("  · skipped: #{reason}")
        {:skip, reason}

      {:error, reason} ->
        Mix.shell().info([:red, "  ✗ failed: #{inspect(reason)}", :reset])
        {:error, reason}
    end
  end

  defp ensure_running(%Harness{} = harness) do
    case Harnesses.current_machine(harness) do
      nil ->
        {:skip, "no machine — never provisioned or already destroyed"}

      %{external_id: nil} ->
        {:skip, "machine row but no external_id — partial provision"}

      machine ->
        {:ok, machine}
    end
  end

  defp check_old_conf(%Harness{} = harness) do
    # `test -f` returns 0 for present, 1 for absent. `Harnesses.exec` only
    # surfaces the stdout/stderr; we rely on `&& echo` to disambiguate.
    case Harnesses.exec(harness, [
           "sh",
           "-c",
           "test -f #{@old_conf} && echo present || echo absent"
         ]) do
      {:ok, output} ->
        case String.trim(output) do
          "present" -> {:ok, :present}
          "absent" -> {:skip, "no #{@old_conf} — brain isn't running the old recipe"}
          other -> {:error, {:unexpected_check_output, other}}
        end

      {:error, _} = err ->
        err
    end
  end

  defp read_interval(%Harness{} = harness) do
    # Old conf had `environment=INTERVAL_S="1800"` (or similar). Parse
    # the integer out; fall back to 1800 (30 min, the recipe's default)
    # if the line isn't there.
    script =
      "grep -E '^environment=' #{@old_conf} " <>
        "| grep -oE 'INTERVAL_S=\"[0-9]+\"' " <>
        "| grep -oE '[0-9]+' " <>
        "| head -1"

    cmd = ["sh", "-c", script]

    case Harnesses.exec(harness, cmd) do
      {:ok, output} ->
        case output |> String.trim() |> Integer.parse() do
          {n, _} when n > 0 -> {:ok, n}
          # No interval found; assume the recipe default.
          _ -> {:ok, 1800}
        end

      {:error, _} = err ->
        err
    end
  end

  defp maybe_check_already_migrated(%Harness{} = harness) do
    case Harnesses.exec(harness, [
           "sh",
           "-c",
           "openclaw cron list 2>/dev/null | grep -c #{@new_cron_job} || true"
         ]) do
      {:ok, output} ->
        case output |> String.trim() |> Integer.parse() do
          {0, _} ->
            :ok

          {_, _} ->
            {:skip,
             "already has openclaw cron job '#{@new_cron_job}' — partial prior migration; remove it first"}

          _ ->
            :ok
        end

      {:error, _} ->
        # If the cron list call fails (e.g., gateway down), don't
        # block migration — the apply step will surface the error
        # there with a clearer message.
        :ok
    end
  end

  defp maybe_apply(_brain, _schedule, false), do: :ok

  defp maybe_apply(%Harness{} = harness, schedule, true) do
    # 1. Write the new runner script.
    runner_body = email_ingest_runner_body()

    write_cmd = [
      "sh",
      "-c",
      "mkdir -p /data/bin && cat > #{@new_runner} <<'GBRAIN_MIGRATE_EOF'\n" <>
        runner_body <>
        "\nGBRAIN_MIGRATE_EOF\nchmod +x #{@new_runner}"
    ]

    with {:ok, _} <- Harnesses.exec(harness, write_cmd),
         # 2. Register openclaw cron job.
         {:ok, _} <-
           Harnesses.exec(harness, [
             "openclaw",
             "cron",
             "add",
             @new_cron_job,
             "--schedule",
             schedule,
             "--command",
             @new_runner
           ]),
         # 3. Stop the old supervisord program (best-effort — it may
         #    not be running if supervisord already failed to load it
         #    after the [include] block was removed from the image).
         {:ok, _} <-
           Harnesses.exec(harness, [
             "sh",
             "-c",
             "supervisorctl stop #{@old_program} 2>/dev/null || true"
           ]),
         # 4. Remove the old conf file so a future container recreate
         #    can't accidentally relaunch the old loop.
         {:ok, _} <- Harnesses.exec(harness, ["rm", "-f", @old_conf]) do
      :ok
    end
  end

  # Convert the old loop interval (seconds) to a cron expression. Old
  # behavior: sleep INTERVAL_S between fires (with ±150s jitter).
  # New behavior: openclaw cron fires on a clock schedule. We pick the
  # closest standard interval.
  #
  # Public for testing — pure mapping, worth pinning each clause so a
  # well-intentioned bucket-resize doesn't silently shift every brain's
  # cadence on re-migration.
  @doc false
  def interval_to_cron(seconds) when seconds <= 600, do: "*/10 * * * *"
  def interval_to_cron(seconds) when seconds <= 1200, do: "*/15 * * * *"
  def interval_to_cron(seconds) when seconds <= 2400, do: "*/30 * * * *"
  def interval_to_cron(seconds) when seconds <= 5400, do: "0 * * * *"
  def interval_to_cron(_seconds), do: "0 */3 * * *"

  # Public for testing — the body of the runner script written into
  # the container. Pinning its shape stops us from accidentally
  # dropping the `set -euo pipefail`, the log path, or one of the two
  # gbrain-email-collector invocations.
  @doc false
  def email_ingest_runner_body do
    """
    #!/usr/bin/env bash
    # Written by mix gbrain.email_recipe.migrate. Invoked by
    # `openclaw cron` (job: email-ingest) on the user-chosen cadence.
    # Pulls new mail since the last run, digests it, logs to
    # /data/watches/email-to-brain/run.log.
    set -euo pipefail
    LOG="/data/watches/email-to-brain/run.log"
    mkdir -p "$(dirname "$LOG")"
    echo "$(date -Iseconds) start" >> "$LOG"
    gbrain-email-collector collect --since 3d >> "$LOG" 2>&1
    gbrain-email-collector digest >> "$LOG" 2>&1
    echo "$(date -Iseconds) done" >> "$LOG"
    """
  end
end
