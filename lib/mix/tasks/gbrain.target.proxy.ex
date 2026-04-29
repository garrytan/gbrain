defmodule Mix.Tasks.Gbrain.Target.Proxy do
  @moduledoc """
  Locally proxy ports on a target's mothership Fly app.

      mix gbrain.target.proxy staging
      mix gbrain.target.proxy staging 4302:4000
      mix gbrain.target.proxy staging 4302:4000 5435:5432

  Wraps `flyctl proxy` so the staging mothership (and anything it
  exposes) is reachable at `http://localhost:<port>`. Default
  forward is `4302:4000` — the mothership's internal Phoenix port.

  Each remaining argument is a literal `flyctl proxy` port pair:
  `<local>:<remote>`. Pass as many as you like; flyctl multiplexes
  them on a single wireguard tunnel.

  Ctrl-C to stop. `FLY_ACCESS_TOKEN` is auto-sourced from `.env` if
  not already in the env.

  > Tip: for *whole-network* access (resolve `*.internal`, hit any
  > tenant brain by hostname), use `mix gbrain.target.ssh` instead —
  > it puts you inside a Fly Machine where the private DNS already
  > works. `proxy` is the right tool when you want a port reachable
  > from your laptop's browser or local mix tasks.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Proxy mothership ports to localhost via flyctl"

  @default_pair "4302:4000"

  @impl Mix.Task
  def run(args) do
    {target, port_pairs} = parse_args(args)
    app = GBrain.Targets.CLI.mothership_app_name!(target)
    pairs = if port_pairs == [], do: [@default_pair], else: port_pairs

    Enum.each(pairs, &assert_port_pair!/1)

    Mix.shell().info("""
    [proxy] target=#{target} app=#{app}
       forwarding: #{Enum.join(pairs, ", ")}
       Ctrl-C to stop.
    """)

    GBrain.Targets.CLI.flyctl!(["proxy" | pairs] ++ ["-a", app])
  end

  # Disambiguate: a target name vs. a port pair. Anything containing
  # `:` is a port pair; the first non-`:` arg is the target.
  defp parse_args(args) do
    {target_args, port_args} = Enum.split_with(args, &(!String.contains?(&1, ":")))
    target = GBrain.Targets.CLI.resolve_target!(target_args)
    {target, port_args}
  end

  defp assert_port_pair!(pair) do
    case String.split(pair, ":") do
      [local, remote] ->
        unless valid_port?(local) and valid_port?(remote) do
          Mix.raise("Invalid port pair: #{inspect(pair)} — expected <local>:<remote>")
        end

      _ ->
        Mix.raise("Invalid port pair: #{inspect(pair)} — expected <local>:<remote>")
    end
  end

  defp valid_port?(s) do
    case Integer.parse(s) do
      {n, ""} when n > 0 and n < 65_536 -> true
      _ -> false
    end
  end
end
