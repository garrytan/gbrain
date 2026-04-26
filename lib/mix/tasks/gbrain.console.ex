defmodule Mix.Tasks.Gbrain.Console do
  @moduledoc """
  Open an IEx console attached to the running dev server (the one
  started by `mix gbrain.server`). Equivalent to:

      iex --sname inspect-<pid> --cookie gstack-dev --remsh gstack-dev@<short-hostname>

  Once attached, you're inside the same BEAM as Phoenix — query the
  Repo, inspect Oban jobs, send messages to LiveView processes,
  whatever you need.

  Examples:

      iex(gstack-dev@host)1> brain = GStack.Brains.get(2) |> GStack.Brains.with_runtime()
      iex(gstack-dev@host)2> GStack.Brains.last_provision_job(brain)

  Requires that `mix gbrain.server` is already running in another
  terminal (so the gstack-dev node exists for us to attach to). If
  it's not, you'll get a connection error from IEx.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: []

  @shortdoc "Attach an IEx console to the running mix gbrain.server node"

  @target "gstack-dev"
  @cookie "gstack-dev"

  @impl Mix.Task
  def run(_args) do
    iex =
      System.find_executable("iex") ||
        Mix.raise("`iex` not on PATH; install Elixir or fix your PATH")

    short_host = String.trim(:os.cmd(~c"hostname -s") |> to_string())
    inspect_sname = "inspect-#{System.unique_integer([:positive])}"
    remsh = "#{@target}@#{short_host}"

    port =
      Port.open(
        {:spawn_executable, iex},
        [
          :exit_status,
          :nouse_stdio,
          args: ["--sname", inspect_sname, "--cookie", @cookie, "--remsh", remsh]
        ]
      )

    receive do
      {^port, {:exit_status, status}} -> System.halt(status)
    end
  end
end
