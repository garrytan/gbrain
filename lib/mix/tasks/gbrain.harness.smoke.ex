defmodule Mix.Tasks.Gbrain.Harness.Smoke do
  @moduledoc """
  End-to-end smoke test for a single brain. One command, one boolean
  answer about whether the openclaw → mothership-proxy → Anthropic
  stack is alive on that brain.

      HARNESS=3 mix gbrain.harness.smoke
      HARNESS=3 mix gbrain.harness.smoke --json

  Runs four checks in order, short-circuiting on the first failure:

    1. **health**          — gateway /healthz responds with 200
    2. **config_parse**    — runtime config files exist + parse as JSON
    3. **inference_fire**  — one agent turn lands a reply
    4. **inference_row**   — a matching `inference_usage` row appears

  Exit code is 0 on full success, non-zero on any failure (with a
  reason printed to stderr).

  `--json` writes a machine-readable result to stdout (a single JSON
  object) and suppresses the human-readable header so the output is
  pipeable into `jq` / a shell script.

  This is the **operator-facing wrapper**. The work lives in
  `GBrain.Harnesses.SmokeTest` (the dispatcher) +
  `GBrain.Harnesses.OpenClaw.SmokeTest` (the openclaw implementation).
  Code that wants to smoke a brain from Elixir should call
  `GBrain.Harnesses.SmokeTest.run/2` directly.

  ## Production safety

  Smoke uses a dedicated `smoke-test` session id that customer chat
  UIs filter out, so it doesn't pollute any visible conversation.
  That said, the `feedback_no_chatting_production_harnesses` rule
  still applies — restrict prod usage to allowlisted brains
  (`@overton.xyz`, `@garryslist.org`, `bradgessler@gmail.com`) until
  the chat-isolation invariant has more eyes on it.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "End-to-end smoke test for one brain (health → config → inference)"

  @switches [
    json: :boolean,
    poll_timeout_ms: :integer,
    poll_interval_ms: :integer,
    exec_timeout_ms: :integer
  ]

  @impl Mix.Task
  def run(args) do
    {opts, _rest} = OptionParser.parse!(args, switches: @switches)

    Mix.Task.run("app.start")

    harness_id = parse_harness_id()
    json? = Keyword.get(opts, :json, false)

    run_opts =
      opts
      |> Keyword.take([:poll_timeout_ms, :poll_interval_ms, :exec_timeout_ms])

    unless json?, do: print_header(harness_id)

    case GBrain.Harnesses.SmokeTest.run(harness_id, run_opts) do
      {:ok, result} ->
        emit(result, json?, nil)
        # explicit exit 0 — Mix bubbles up only on raise/exit
        :ok

      {:error, reason, result} ->
        emit(result, json?, reason)
        # Mix.raise sets exit code 1
        Mix.raise("smoke failed: #{reason}")
    end
  end

  # ── output ────────────────────────────────────────────────────────

  defp print_header(harness_id) do
    IO.puts("")

    IO.puts(
      IO.ANSI.bright() <>
        "── Smoke test: brain ##{harness_id} " <>
        String.duplicate("─", max(0, 40)) <> IO.ANSI.reset()
    )
  end

  defp emit(result, true, reason) do
    payload =
      result
      |> Map.put(:ok, reason == nil)
      |> Map.put(:error, reason)
      |> stringify_steps()

    IO.puts(Jason.encode!(payload))
  end

  defp emit(result, false, reason) do
    Enum.each(result.steps, &print_step/1)

    IO.puts("")
    IO.puts("  duration: #{result.duration_ms}ms")

    case reason do
      nil ->
        IO.puts(IO.ANSI.green() <> "  result: OK" <> IO.ANSI.reset())

      _ ->
        IO.puts(IO.ANSI.red() <> "  result: FAILED (#{reason})" <> IO.ANSI.reset())
        IO.write(:stderr, "smoke failed at step: #{reason}\n")
    end
  end

  defp print_step(%{step: step, ok: ok?, detail: detail}) do
    icon =
      if ok?,
        do: IO.ANSI.green() <> "✓" <> IO.ANSI.reset(),
        else: IO.ANSI.red() <> "✗" <> IO.ANSI.reset()

    name = step |> Atom.to_string() |> String.pad_trailing(16)
    IO.puts("  #{icon}  #{name}  #{format_detail(detail)}")
  end

  defp format_detail(detail) when is_binary(detail), do: detail

  defp format_detail(detail) when is_map(detail) do
    detail
    |> Enum.map(fn {k, v} -> "#{k}=#{inspect(v)}" end)
    |> Enum.join(" ")
  end

  defp format_detail(detail), do: inspect(detail)

  defp stringify_steps(%{steps: steps} = result) do
    %{result | steps: Enum.map(steps, &stringify_step/1)}
  end

  defp stringify_step(%{step: step, ok: ok?, detail: detail}) do
    %{
      "step" => Atom.to_string(step),
      "ok" => ok?,
      "detail" => stringify_detail(detail)
    }
  end

  defp stringify_detail(detail) when is_binary(detail), do: detail
  defp stringify_detail(detail) when is_number(detail) or is_boolean(detail), do: detail
  defp stringify_detail(nil), do: nil

  defp stringify_detail(detail) when is_map(detail) do
    Map.new(detail, fn {k, v} ->
      {to_string(k), stringify_scalar(v)}
    end)
  end

  defp stringify_detail(detail), do: inspect(detail)

  defp stringify_scalar(%DateTime{} = dt), do: DateTime.to_iso8601(dt)

  defp stringify_scalar(v) when is_atom(v) and not is_boolean(v) and not is_nil(v),
    do: to_string(v)

  defp stringify_scalar(v), do: v

  defp parse_harness_id do
    case System.get_env("HARNESS") do
      nil ->
        Mix.raise("Pass HARNESS=<id> in the environment.")

      str ->
        case Integer.parse(str) do
          {n, ""} when n > 0 -> n
          _ -> Mix.raise("HARNESS must be a positive integer (got #{inspect(str)})")
        end
    end
  end
end
