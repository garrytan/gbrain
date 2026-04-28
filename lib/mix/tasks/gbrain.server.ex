defmodule Mix.Tasks.Gbrain.Server do
  @moduledoc """
  Start the dev server with an IEx console attached. Equivalent to:

      iex --sname gbrain-dev --cookie gbrain-dev -S mix phx.server

  Once running, you can attach a second console from another terminal
  with `mix gbrain.console`.

      mix gbrain.server

  Spawns IEx as a subprocess sharing this terminal's stdin/stdout/stderr
  (`:nouse_stdio` Port option) so IEx gets a real TTY and behaves
  identically to running `iex -S mix phx.server` directly.

  ## Signal handling

  When `overmind`/`foreman`/your shell sends SIGTERM or SIGINT (Ctrl+C)
  to this task, we forward the signal to the IEx subprocess by OS pid.
  Without that propagation the BEAM child outlives its parent and
  squats `gbrain-dev@<host>` in epmd, refusing the next start with
  *"the name gbrain-dev@<host> seems to be in use by another Erlang
  node."* If that does happen anyway, kill the leaked BEAM with
  `lsof -i :4300 -nP | grep beam | awk '{print $2}' | xargs kill -9`.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: []

  @shortdoc "Start the dev server with IEx attached (sname: gbrain-dev)"

  @sname "gbrain-dev"
  @cookie "gbrain-dev"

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

    os_pid =
      case Port.info(port, :os_pid) do
        {:os_pid, pid} -> pid
        _ -> nil
      end

    install_signal_forwarders(os_pid)

    receive do
      {^port, {:exit_status, status}} -> System.halt(status)
    end
  end

  # Forward SIGTERM/SIGINT/SIGQUIT to the IEx subprocess so a clean
  # shutdown propagates through the BEAM running Phoenix. Without this
  # the parent Mix process dies on signal but the IEx child keeps
  # running, leaking the epmd registration and the listening socket.
  defp install_signal_forwarders(nil), do: :ok

  defp install_signal_forwarders(os_pid) do
    for signal <- [:sigterm, :sigint, :sigquit] do
      try do
        System.trap_signal(signal, fn ->
          # Best-effort SIGTERM. Don't escalate to SIGKILL here — give
          # Phoenix/IEx a chance to drain. If the user wants harder
          # they can send a second signal.
          _ = System.cmd("kill", ["-TERM", Integer.to_string(os_pid)], stderr_to_stdout: true)
          :ok
        end)
      rescue
        # Older Elixir without trap_signal/3, or a signal we're not
        # allowed to trap — fall through. The dev-server-leak case
        # still happens in that case; the user can manually clean up.
        _ -> :ok
      end
    end

    :ok
  end
end
