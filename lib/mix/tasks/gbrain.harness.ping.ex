defmodule Mix.Tasks.Gbrain.Harness.Ping do
  @moduledoc """
  Pure-TCP latency probe to a brain's gateway port. No LLM, no
  openclaw protocol, no JSONRPC, no auth — just `:gen_tcp.connect/4`
  to the published endpoint, measuring the time to socket-open.

      HARNESS=7 mix gbrain.harness.ping              # 5 pings, then exit
      HARNESS=7 mix gbrain.harness.ping --count 20   # 20 pings, then exit
      HARNESS=7 mix gbrain.harness.ping --loop       # ping every 1s forever
      HARNESS=7 mix gbrain.harness.ping --loop --interval 5
                                                 # every 5s forever

  Use this when you want to separate "is the network slow?" from
  "is the agent loop slow?". A typical chat round-trip is ~9s; this
  TCP probe should be in the milliseconds. If they diverge, the
  bottleneck is on the brain side (agent loop, model latency).

  Loop mode prints one line per probe (timestamp + latency or error)
  and is safe to leave running — it's a long-running tail-style
  command. Ctrl-C to stop.

  Adapter-agnostic: reads the endpoint via `Harnesses.endpoint/1`
  (Docker on dev, Fly flycast on staging/prod).
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "TCP-only latency probe to a brain's gateway (no LLM, no openclaw)"

  @default_count 5
  @default_interval_seconds 1
  @connect_timeout_ms 5_000

  @impl Mix.Task
  def run(args) do
    {opts, _, _} =
      OptionParser.parse(args,
        strict: [count: :integer, loop: :boolean, interval: :integer]
      )

    Mix.Task.run("app.start")

    harness_id = parse_harness_id()
    harness = GBrain.Harnesses.get(harness_id) || Mix.raise("No harness with id #{harness_id}")
    harness = GBrain.Harnesses.with_runtime(harness)

    {host, port} = resolve_endpoint!(harness)

    Mix.shell().info(
      IO.ANSI.faint() <>
        "[ping] harness=#{harness.id} #{host}:#{port} (raw TCP connect, no protocol)" <>
        IO.ANSI.reset()
    )

    cond do
      Keyword.get(opts, :loop, false) ->
        interval_ms = (Keyword.get(opts, :interval, @default_interval_seconds) |> max(1)) * 1000
        loop(host, port, interval_ms)

      true ->
        count = Keyword.get(opts, :count, @default_count)
        if count < 1, do: Mix.raise("--count must be a positive integer (got #{count})")
        once(host, port, count)
    end
  end

  defp once(host, port, count) do
    samples =
      Enum.map(1..count, fn i ->
        case probe(host, port) do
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

  defp loop(host, port, interval_ms) do
    Stream.repeatedly(fn -> probe(host, port) end)
    |> Stream.each(fn result ->
      ts = DateTime.utc_now() |> DateTime.to_iso8601()

      case result do
        {:ok, us} ->
          Mix.shell().info("#{ts}  #{format_ms(us)} ms")

        {:error, reason} ->
          Mix.shell().error("#{ts}  error: #{inspect(reason)}")
      end

      Process.sleep(interval_ms)
    end)
    |> Stream.run()
  end

  # Single TCP connect probe. Returns the connect-time in microseconds
  # on success. We close immediately — we just want "could we open a
  # socket and how long did it take", not "did the server speak the
  # right protocol".
  defp probe(host, port) do
    addr = String.to_charlist(host)
    t0 = System.monotonic_time(:microsecond)

    case :gen_tcp.connect(addr, port, [:binary, active: false], @connect_timeout_ms) do
      {:ok, sock} ->
        us = System.monotonic_time(:microsecond) - t0
        :gen_tcp.close(sock)
        {:ok, us}

      {:error, reason} ->
        {:error, reason}
    end
  end

  defp resolve_endpoint!(harness) do
    case GBrain.Harnesses.endpoint(harness) do
      {:ok, %{endpoint_url: url}} when is_binary(url) ->
        case URI.parse(url) do
          %URI{host: host, port: port} when is_binary(host) and is_integer(port) ->
            {host, port}

          _ ->
            Mix.raise("brain endpoint URL is unparseable: #{inspect(url)}")
        end

      {:error, reason} ->
        Mix.raise("brain has no endpoint: #{inspect(reason)}")
    end
  end

  @doc """
  Convert a microsecond duration to a millisecond string with two
  decimal places. Public so the unit test pins the format without
  having to scrape it out of stdout.
  """
  @spec format_ms(integer()) :: String.t()
  def format_ms(us), do: :erlang.float_to_binary(us / 1000, decimals: 2)

  defp parse_harness_id do
    case System.get_env("HARNESS") do
      nil ->
        Mix.raise("Pass HARNESS=<id> in the environment.")

      str ->
        case Integer.parse(str) do
          {n, ""} when n > 0 -> n
          _ -> Mix.raise("BRAIN must be a positive integer (got #{inspect(str)})")
        end
    end
  end
end
