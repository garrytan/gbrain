defmodule Mix.Tasks.Gbrain.Brain.Ping do
  @moduledoc """
  Measure transport-only latency between the mothership and a brain's
  openclaw gateway. No LLM, no agent loop — just the WS round-trip
  for the JSONRPC `"health"` method.

      BRAIN=7 mix gbrain.brain.ping
      BRAIN=7 mix gbrain.brain.ping --count 20

  Use this to separate "is the network slow?" from "is the agent
  loop slow?". A typical chat round-trip on staging is ~9s; this
  ping is ~14ms. If you observe ping latency in the seconds range
  the network is genuinely the problem; otherwise the agent loop
  (system prompt + tools + Anthropic) is the cost.

  Adapter-agnostic: works against Docker (dev) or Fly (staging/prod)
  via the existing `Brains.endpoint` / `Brains.auth_token` plumbing.

  Read-only — works against any target without the `--allow-write`
  override.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Time the WS round-trip to a brain's gateway (no LLM)"

  @default_count 5

  @impl Mix.Task
  def run(args) do
    {opts, _, _} = OptionParser.parse(args, strict: [count: :integer])
    count = Keyword.get(opts, :count, @default_count)

    if count < 1 do
      Mix.raise("--count must be a positive integer (got #{count})")
    end

    Mix.Task.run("app.start")

    brain_id = parse_brain_id()
    brain = GBrain.Brains.get(brain_id) || Mix.raise("No brain with id #{brain_id}")
    brain = GBrain.Brains.with_runtime(brain)

    Mix.shell().info(
      IO.ANSI.faint() <>
        "[ping] brain=#{brain.id} #{count} round-trip(s) of WS health (no LLM)" <>
        IO.ANSI.reset()
    )

    samples =
      Enum.map(1..count, fn i ->
        case GBrain.OpenClaw.ping(brain) do
          {:ok, us} ->
            Mix.shell().info("  ##{i}  #{format_ms(us)} ms")
            us

          {:error, reason} ->
            Mix.shell().error("  ##{i}  error: #{inspect(reason)}")
            nil
        end
      end)
      |> Enum.reject(&is_nil/1)

    case samples do
      [] ->
        Mix.raise("All ping attempts failed.")

      _ ->
        Mix.shell().info("""

        avg=#{format_ms(div(Enum.sum(samples), length(samples)))} ms  \
        min=#{format_ms(Enum.min(samples))} ms  \
        max=#{format_ms(Enum.max(samples))} ms  \
        n=#{length(samples)}\
        """)
    end
  end

  defp format_ms(us), do: :erlang.float_to_binary(us / 1000, decimals: 2)

  defp parse_brain_id do
    case System.get_env("BRAIN") do
      nil ->
        Mix.raise("Pass BRAIN=<id> in the environment.")

      str ->
        case Integer.parse(str) do
          {n, ""} when n > 0 -> n
          _ -> Mix.raise("BRAIN must be a positive integer (got #{inspect(str)})")
        end
    end
  end
end
