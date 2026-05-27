defmodule Mix.Tasks.Gbrain.Harness.Security.Audit do
  @moduledoc """
  Re-run `openclaw security audit --fix --json` inside a brain's
  container, parse the JSON, and insert the findings into
  `harness_security_findings` via
  `GBrain.HarnessControl.SecurityAudit.record_boot_audit/3`.

      HARNESS=3 mix gbrain.harness.security.audit

  The same audit runs automatically at every brain boot via
  `entrypoint.sh`. Use this task when you want to re-run on demand
  (e.g. after editing a configuration file in the live container, or
  when triaging an operator-reported issue without rebooting).

  Prints the per-finding summary to stdout. `--quiet` suppresses
  everything but the count line.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  alias GBrain.HarnessControl.SecurityAudit
  alias GBrain.Harnesses

  @shortdoc "Re-run the boot-time openclaw security audit and record findings"

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    quiet? = "--quiet" in args
    harness_id = harness_id_from_env()
    harness = Harnesses.get(harness_id) || Mix.raise("No brain with id #{harness_id}")

    audit_cmd = [
      "bash",
      "-lc",
      ~s(printf '[entrypoint] GBRAIN_SECURITY_AUDIT_JSON BEGIN\\n'; ) <>
        ~s(openclaw security audit --fix --json; ) <>
        ~s(printf '\\n[entrypoint] GBRAIN_SECURITY_AUDIT_JSON END\\n')
    ]

    case Harnesses.exec(harness, audit_cmd) do
      {:ok, output} ->
        case SecurityAudit.record_boot_audit(harness, output, actor: :system) do
          {:ok, %{count: count, auto_fixed: a, requires_action: r}} ->
            unless quiet? do
              IO.puts("Recorded #{count} findings (auto-fixed: #{a}, requires action: #{r}).")
              print_recent(harness)
            else
              IO.puts(count)
            end

          {:error, reason} ->
            Mix.raise("security audit recording failed: #{inspect(reason)}")
        end

      {:error, reason} ->
        Mix.raise("exec failed: #{inspect(reason)}")
    end
  end

  defp harness_id_from_env do
    case System.get_env("HARNESS") do
      nil -> Mix.raise("HARNESS=<id> is required")
      raw -> raw |> String.to_integer()
    end
  end

  defp print_recent(harness) do
    case SecurityAudit.list_recent(harness, outcome: :requires_action, limit: 20) do
      [] ->
        IO.puts("\nNo operator-actionable findings.")

      rows ->
        IO.puts("\nOperator-actionable findings (newest first):")

        Enum.each(rows, fn row ->
          IO.puts("  [#{row.severity}] #{row.check_id} — #{row.summary}")
        end)
    end
  end
end
