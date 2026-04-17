defmodule GStack.Infra.Adapters.Docker do
  @moduledoc """
  Docker implementation of `GStack.Infra.MachineAdapter`. Used for local
  development. Shells out to the `docker` CLI.

  * "Machine" = a container named `gbrain-<slug>`
  * "Volume" = a docker named volume `gbrain-<slug>`
  * Each tenant gets a host port from a small range (18000-18999) derived
    from the slug so restarts are stable.
  """

  @behaviour GStack.Infra.MachineAdapter

  @image "gbrain-runtime:dev"
  @port_base 18_000
  @port_span 1_000

  @type slug :: String.t()

  # ---------------------------------------------------------------------
  # Public API
  # ---------------------------------------------------------------------

  @impl true
  def create_volume(slug, _opts \\ []) do
    name = volume_name(slug)

    with {:ok, _} <- cmd(["volume", "create", name]) do
      {:ok, %{id: name}}
    end
  end

  @impl true
  def destroy_volume(volume_id) do
    case cmd(["volume", "rm", "-f", volume_id]) do
      {:ok, _} -> :ok
      err -> err
    end
  end

  @impl true
  def create_machine(slug, opts \\ []) do
    name = machine_name(slug)
    image = Keyword.get(opts, :image, @image)
    host_port = host_port_for(slug)
    volume = volume_name(slug)
    env = Keyword.get(opts, :env, [])

    args =
      ["run", "-d", "--name", name, "--restart", "unless-stopped"] ++
        Enum.flat_map(env, fn {k, v} -> ["-e", "#{k}=#{v}"] end) ++
        ["-v", "#{volume}:/data", "-p", "#{host_port}:8787", image]

    case cmd(args) do
      {:ok, _container_id} ->
        {:ok, %{id: name, endpoint: %{host: "localhost", port: host_port}}}

      {:error, msg} = err ->
        if already_exists?(msg) do
          _ = start_machine(name)
          {:ok, %{id: name, endpoint: %{host: "localhost", port: host_port}}}
        else
          err
        end
    end
  end

  @impl true
  def start_machine(machine_id) do
    case cmd(["start", machine_id]) do
      {:ok, _} -> :ok
      err -> err
    end
  end

  @impl true
  def stop_machine(machine_id) do
    case cmd(["stop", machine_id]) do
      {:ok, _} -> :ok
      err -> err
    end
  end

  @impl true
  def restart_machine(machine_id) do
    case cmd(["restart", machine_id]) do
      {:ok, _} -> :ok
      err -> err
    end
  end

  @impl true
  def destroy_machine(machine_id) do
    case cmd(["rm", "-f", machine_id]) do
      {:ok, _} -> :ok
      err -> err
    end
  end

  @impl true
  def get_status(machine_id) do
    case cmd(["inspect", "-f", "{{.State.Status}}", machine_id]) do
      {:ok, output} ->
        {:ok, parse_status(String.trim(output))}

      {:error, msg} ->
        if String.contains?(msg, "No such object") do
          {:ok, :missing}
        else
          {:error, msg}
        end
    end
  end

  @impl true
  def exec(machine_id, cmd) when is_list(cmd) do
    case cmd(["exec", machine_id] ++ cmd) do
      {:ok, output} -> {:ok, output}
      err -> err
    end
  end

  # ---------------------------------------------------------------------
  # Name helpers (public for tests & introspection)
  # ---------------------------------------------------------------------

  @spec machine_name(slug()) :: String.t()
  def machine_name(slug), do: "gbrain-" <> slug

  @spec volume_name(slug()) :: String.t()
  def volume_name(slug), do: "gbrain-" <> slug

  @spec host_port_for(slug()) :: pos_integer()
  def host_port_for(slug) do
    <<hash::32, _::binary>> = :crypto.hash(:sha256, slug)
    @port_base + rem(hash, @port_span)
  end

  # ---------------------------------------------------------------------
  # Internals
  # ---------------------------------------------------------------------

  defp parse_status("running"), do: :started
  defp parse_status("exited"), do: :stopped
  defp parse_status("created"), do: :stopped
  defp parse_status("paused"), do: :stopped
  defp parse_status("dead"), do: :failed
  defp parse_status(_), do: :failed

  defp already_exists?(msg),
    do:
      String.contains?(msg, "already in use") or
        String.contains?(msg, "is already in use by container")

  defp cmd(args) do
    runner = Application.get_env(:gstack, :docker_runner, &default_runner/1)
    runner.(args)
  end

  defp default_runner(args) do
    case System.cmd("docker", args, stderr_to_stdout: true) do
      {output, 0} -> {:ok, output}
      {output, _} -> {:error, output}
    end
  end
end
