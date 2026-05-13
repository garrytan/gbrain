defmodule Mix.Tasks.Gbrain.Harness.Netcheck do
  @moduledoc """
  Diagnose the network path between this mothership and a brain's
  gateway. Each step reports the wire-level result so when chat
  hangs you can see immediately whether the failure is DNS, TCP, or
  the gateway itself.

      HARNESS=3 mix gbrain.harness.netcheck

  Steps:

    * **DNS** — resolve the brain's hostname to an address. Failure
      here means the brain isn't published on the platform's
      private network (Fly: Flycast IP not allocated; Docker: container
      not running on the expected host).
    * **TCP** — open a socket to the gateway port. Failure means the
      route exists but nothing's listening, or the route is blocked
      between us and the brain.
    * **HTTP /health** — call the gateway's health endpoint, which
      the openclaw plugin's heartbeat probe also hits. A 200 with
      `{"ok":true}` proves the path is healthy end-to-end.

  Run from the mothership process — `mix gbrain.console` and call
  `Mix.Task.run("gbrain.harness.netcheck", [])` after setting `BRAIN`.
  Running from a laptop won't reach the brain over the platform's
  private network.

  This task does **not** test the WebSocket upgrade. If HTTP
  succeeds, the upgrade succeeds; if the agent presence channel is
  failing while HTTP works, that's a different bug worth a separate
  investigation.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain, Req]

  @shortdoc "Probe the network path to a brain's gateway"

  @tcp_timeout_ms 5_000
  @http_timeout_ms 5_000

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    harness_id = parse_harness_id()
    harness = GBrain.Harnesses.get(harness_id) || Mix.raise("No harness with id #{harness_id}")
    harness = GBrain.Harnesses.with_runtime(harness)

    case extract_endpoint(harness) do
      {:error, reason} ->
        section("Endpoint")
        IO.puts("  no endpoint: #{reason}")
        IO.puts("\n  Run `mix gbrain.harness.compute HARNESS=#{harness_id}` to see why.")

      {:ok, host, port} ->
        section("Endpoint")
        print_kvs([{"host", host}, {"port", port}])

        addrs = run_dns(host)
        run_tcp(host, port, addrs)
        run_http(host, port)
    end
  end

  defp extract_endpoint(harness) do
    case GBrain.Harnesses.endpoint(harness) do
      {:ok, %{endpoint_url: url}} when is_binary(url) ->
        case URI.parse(url) do
          %URI{host: host, port: port} when is_binary(host) and is_integer(port) ->
            {:ok, host, port}

          _ ->
            {:error, "endpoint_url unparseable: #{inspect(url)}"}
        end

      {:error, reason} ->
        {:error, inspect(reason)}
    end
  end

  defp run_dns(host) do
    section("DNS")
    started = monotonic_ms()

    # `:inet.getaddrs/2` resolves both A and AAAA records (Fly's
    # private 6PN is v6-only). Try v6 first since that's where
    # Flycast lives; fall back to v4.
    case :inet.getaddrs(String.to_charlist(host), :inet6) do
      {:ok, addrs} when addrs != [] ->
        ms = monotonic_ms() - started
        print_kvs([{"family", "inet6"}, {"addrs", format_addrs(addrs)}, {"ms", ms}])
        addrs

      _ ->
        case :inet.getaddrs(String.to_charlist(host), :inet) do
          {:ok, addrs} when addrs != [] ->
            ms = monotonic_ms() - started

            print_kvs([
              {"family", "inet (v6 not found)"},
              {"addrs", format_addrs(addrs)},
              {"ms", ms}
            ])

            addrs

          {:error, reason} ->
            print_kvs([{"error", "getaddrs: #{inspect(reason)}"}])
            []
        end
    end
  end

  defp run_tcp(_host, port, []) do
    section("TCP")
    print_kvs([{"skipped", "no addresses to dial (DNS failed)"}])
    print_kvs([{"port", port}])
  end

  defp run_tcp(_host, port, [addr | _]) do
    section("TCP")
    started = monotonic_ms()

    case :gen_tcp.connect(addr, port, [:binary, active: false], @tcp_timeout_ms) do
      {:ok, socket} ->
        ms = monotonic_ms() - started
        :gen_tcp.close(socket)

        print_kvs([
          {"target", "#{format_addr(addr)}:#{port}"},
          {"connect_ms", ms},
          {"result", "ok"}
        ])

      {:error, reason} ->
        ms = monotonic_ms() - started

        print_kvs([
          {"target", "#{format_addr(addr)}:#{port}"},
          {"after_ms", ms},
          {"error", inspect(reason)}
        ])
    end
  end

  defp run_http(host, port) do
    section("HTTP /health")
    url = "http://#{format_host_for_url(host)}:#{port}/health"
    started = monotonic_ms()

    case Req.get(url, receive_timeout: @http_timeout_ms, retry: false) do
      {:ok, %Req.Response{status: status, body: body}} ->
        ms = monotonic_ms() - started

        print_kvs([
          {"url", url},
          {"status", status},
          {"body", inspect(body) |> String.slice(0, 200)},
          {"ms", ms}
        ])

      {:error, reason} ->
        ms = monotonic_ms() - started

        print_kvs([
          {"url", url},
          {"after_ms", ms},
          {"error", inspect(reason)}
        ])
    end
  end

  defp format_addrs(addrs), do: Enum.map_join(addrs, ", ", &format_addr/1)

  defp format_addr(addr) when tuple_size(addr) == 4 or tuple_size(addr) == 8 do
    addr |> :inet.ntoa() |> to_string()
  end

  # IPv6 hosts must be bracketed in URLs.
  defp format_host_for_url(host) do
    if String.contains?(host, ":"), do: "[#{host}]", else: host
  end

  defp section(title) do
    IO.puts(
      "\n" <>
        IO.ANSI.bright() <>
        "── #{title} " <> String.duplicate("─", max(0, 60 - byte_size(title))) <> IO.ANSI.reset()
    )
  end

  defp print_kvs(kvs) do
    width =
      kvs
      |> Enum.map(fn {k, _} -> byte_size(to_string(k)) end)
      |> Enum.max(fn -> 0 end)

    Enum.each(kvs, fn {k, v} ->
      key = String.pad_trailing(to_string(k), width)
      IO.puts("  #{IO.ANSI.faint()}#{key}#{IO.ANSI.reset()}  #{v}")
    end)
  end

  defp monotonic_ms, do: System.monotonic_time(:millisecond)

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
