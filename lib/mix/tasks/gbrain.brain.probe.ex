defmodule Mix.Tasks.Gbrain.Brain.Probe do
  @moduledoc """
  Hammer the L2 health probe path for a brain repeatedly and report
  the distribution of outcomes. Same call shape as `HealthMonitor`'s
  `probe_app_health(:memory, …)` → `Memories.app_health/2` →
  `Req.get(/health) |> classify_health_response/1`.

  Use this when the UI says "degraded" but the brain looks fine —
  if a real fraction of probes returns anything other than `:ok`,
  the underlying flicker is real and we can see what shape it takes.

      BRAIN=5 mix gbrain.brain.probe              # 50 probes, default
      BRAIN=5 N=200 mix gbrain.brain.probe        # 200 probes
      BRAIN=5 N=200 GAP_MS=50 mix gbrain.brain.probe  # 200 probes spaced 50ms apart

  Output: count + percentage of each outcome, plus the first non-ok
  response so you can see what gbrain returned.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Hammer the brain's L2 health probe and report results"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    memory_id = parse_int!("BRAIN")
    n = parse_int!("N", 50)
    gap_ms = parse_int!("GAP_MS", 0)

    memory =
      GBrain.Memories.get(memory_id) ||
        Mix.raise("No memory with id #{memory_id}")

    machine =
      GBrain.Memories.current_machine(memory) ||
        Mix.raise("Memory ##{memory_id} has no machine attached")

    Mix.shell().info(
      "Probing /health on machine ##{machine.id} #{n} times" <>
        if(gap_ms > 0, do: " (#{gap_ms}ms gap)", else: "")
    )

    Mix.shell().info("")

    results =
      for i <- 1..n do
        if gap_ms > 0 and i > 1, do: Process.sleep(gap_ms)

        started = System.monotonic_time(:millisecond)

        # Match HealthMonitor's call exactly:
        # Machines.http_get(machine, 18789, "/health", retry: false, receive_timeout: 5_000)
        # |> Memories.classify_health_response/1
        result =
          GBrain.Machines.http_get(machine, 18_789, "/health",
            retry: false,
            receive_timeout: 5_000
          )

        classified = GBrain.Memories.classify_health_response(result)

        duration = System.monotonic_time(:millisecond) - started

        %{
          index: i,
          classified: classified,
          duration_ms: duration,
          raw:
            case result do
              {:ok, %Req.Response{status: status, body: body}} ->
                "ok status=#{status} body=#{inspect(body, limit: :infinity, printable_limit: 400)}"

              {:error, reason} ->
                "error #{inspect(reason)}"
            end
        }
      end

    counts = results |> Enum.frequencies_by(& &1.classified)
    total = length(results)

    Mix.shell().info(IO.ANSI.bright() <> "Results" <> IO.ANSI.reset())

    Enum.each(counts, fn {k, c} ->
      pct = Float.round(c / total * 100, 1)
      Mix.shell().info("  #{String.pad_trailing(to_string(k), 14)} #{c}/#{total}  (#{pct}%)")
    end)

    durations = Enum.map(results, & &1.duration_ms)
    Mix.shell().info("")
    Mix.shell().info(IO.ANSI.bright() <> "Latency (ms)" <> IO.ANSI.reset())

    Mix.shell().info(
      "  min #{Enum.min(durations)}  max #{Enum.max(durations)}  avg #{Enum.sum(durations) |> div(total)}"
    )

    non_ok = Enum.reject(results, &(&1.classified == :ok))

    if non_ok != [] do
      Mix.shell().info("")

      Mix.shell().info(
        IO.ANSI.bright() <> IO.ANSI.yellow() <> "Non-:ok responses (first 5)" <> IO.ANSI.reset()
      )

      non_ok
      |> Enum.take(5)
      |> Enum.each(fn r ->
        Mix.shell().info("  ##{r.index} (#{r.duration_ms}ms) classified=#{r.classified}")
        Mix.shell().info("    #{r.raw}")
      end)
    end
  end

  defp parse_int!(env, default \\ nil) do
    case System.get_env(env) do
      nil when default == nil ->
        Mix.raise("Pass #{env}=<integer>")

      nil ->
        default

      str ->
        case Integer.parse(str) do
          {n, ""} -> n
          _ -> Mix.raise("#{env} must be an integer (got #{inspect(str)})")
        end
    end
  end
end
