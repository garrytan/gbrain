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

  ## Startup guard

  Hard-fails (`Mix.raise`) if another `gbrain-dev` BEAM is already
  registered with epmd. Surfaces the offending PID and points at the
  fix (kill or attach via `mix gbrain.console`). Beats the original
  failure shape — IEx silently colliding mid-boot with a confusing
  "name in use" message — by ten seconds of operator confusion.

  ## Signal handling

  When `overmind`/`foreman`/your shell sends SIGTERM or SIGINT (Ctrl+C)
  to this task, we forward the signal to the IEx subprocess by OS pid.
  Without that propagation the BEAM child outlives its parent and
  squats `gbrain-dev@<host>` in epmd, refusing the next start. The
  startup guard catches this on the next run, but the cleaner fix is
  to let signals through.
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

    refuse_if_already_running!()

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

  # Hard fail if another `gbrain-dev` BEAM is already up. The original
  # failure mode was IEx silently colliding on the sname mid-boot and
  # exiting with "name in use" — which is confusing and leaves you
  # wondering whether you broke something. Refuse up-front, name the
  # PID + port, point at the fix.
  defp refuse_if_already_running! do
    case epmd_port_for(@sname) do
      nil ->
        :ok

      port ->
        pid = pid_holding_port(port)

        Mix.raise("""
        Another `#{@sname}` BEAM is already running on epmd port #{port}#{pid_suffix(pid)}.

        That's the same sname `mix gbrain.server` uses, so starting a
        second one would crash with "name in use" mid-boot.

        Either:
          - attach to the existing one with `mix gbrain.console`, or
          - kill it: `kill #{pid || "<pid>"}` (then re-run `mix gbrain.server`)
        """)
    end
  end

  defp epmd_port_for(sname) do
    case System.cmd("epmd", ["-names"], stderr_to_stdout: true) do
      {output, 0} ->
        output
        |> String.split("\n", trim: true)
        |> Enum.find_value(fn line ->
          case Regex.run(~r/^name (\S+) at port (\d+)/, line) do
            [_, ^sname, port] -> String.to_integer(port)
            _ -> nil
          end
        end)

      _ ->
        # epmd not running → no conflict possible yet.
        nil
    end
  end

  defp pid_holding_port(port) do
    case System.cmd("lsof", ["-nP", "-iTCP:#{port}", "-sTCP:LISTEN", "-t"],
           stderr_to_stdout: true
         ) do
      {output, 0} ->
        output |> String.trim() |> String.split("\n") |> List.first()

      _ ->
        nil
    end
  end

  defp pid_suffix(nil), do: ""
  defp pid_suffix(""), do: ""
  defp pid_suffix(pid), do: " (PID #{pid})"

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
