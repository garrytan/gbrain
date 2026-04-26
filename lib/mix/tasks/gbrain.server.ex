defmodule Mix.Tasks.Gbrain.Server do
  @moduledoc """
  Start the dev server with an IEx console attached. Equivalent to:

      iex --sname gstack-dev --cookie gstack-dev -S mix phx.server

  Once running, you can attach a second console from another terminal
  with `mix gbrain.console`.

      mix gbrain.server

  Spawns IEx as a subprocess sharing this terminal's stdin/stdout/stderr
  (`:nouse_stdio` Port option) so IEx gets a real TTY and behaves
  identically to running `iex -S mix phx.server` directly.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: []

  @shortdoc "Start the dev server with IEx attached (sname: gstack-dev)"

  @sname "gstack-dev"
  @cookie "gstack-dev"

  @impl Mix.Task
  def run(_args) do
    iex =
      System.find_executable("iex") ||
        Mix.raise("`iex` not on PATH; install Elixir or fix your PATH")

    port =
      Port.open(
        {:spawn_executable, iex},
        [
          :exit_status,
          :nouse_stdio,
          args: ["--sname", @sname, "--cookie", @cookie, "-S", "mix", "phx.server"]
        ]
      )

    receive do
      {^port, {:exit_status, status}} -> System.halt(status)
    end
  end
end
