defmodule GBrain.Infra.Adapters.Docker do
  @moduledoc """
  Docker implementation of `GBrain.Infra.MachineAdapter`. Used for local
  development. Shells out to the `docker` CLI.

  * "Machine" = a container named `gbrain-<name>`
  * "Volume" = a docker named volume `gbrain-<name>`
  * Each machine gets a host port from a small range (18000-18999)
    derived from the name so restarts are stable.

  Every container and volume is also tagged with Docker labels so the
  mothership (and operators) can find resources it owns even if the
  naming scheme drifts:

      docker ps   -a --filter label=app=gbrain
      docker volume ls --filter label=app=gbrain
      docker rm -f $(docker ps -aq --filter label=app=gbrain)

  See `mix gbrain.runtime.cleanup` for a script that diffs live Docker
  state against the DB and surfaces orphans.
  """

  @behaviour GBrain.Infra.MachineAdapter

  alias GBrain.Infra.KernelPosture

  @image "gbrain-runtime:dev"
  @port_base 18_000
  @port_span 1_000

  # Inside-container port the openclaw gateway listens on.
  @gateway_port 18_789

  # Inside-container port the openclaw-to-gbrain-host plugin's notes
  # HTTP server listens on.
  @notes_port 18_790
  @notes_port_offset 10_000

  @type name :: String.t()

  # ---------------------------------------------------------------------
  # Public API
  # ---------------------------------------------------------------------

  # Docker has no "org" concept. Drift checks are a Fly-only feature.
  @impl true
  def list_org_apps, do: {:ok, []}

  @impl true
  def audit_drift(known_machine_ids) when is_list(known_machine_ids) do
    # Walk every container labeled `app=gbrain` and bucket against the
    # known set. On dev there's no "Fly app" concept, so the orphan
    # bucket carries container names (not app names) — destroy_app is
    # a no-op on Docker; cleanup goes through destroy_machine +
    # destroy_volume directly.
    case cmd(["ps", "-a", "--filter", "label=app=gbrain", "--format", "{{.Names}}"]) do
      {:ok, out} ->
        live_names =
          out |> String.split("\n", trim: true) |> Enum.map(&String.trim/1)

        known = MapSet.new(known_machine_ids)

        {tenant, unknown} =
          Enum.split_with(live_names, &Regex.match?(~r/^gbrain-machine-\d+$/, &1))

        live_ids =
          tenant
          |> Enum.map(fn name ->
            [_, n] = Regex.run(~r/^gbrain-machine-(\d+)$/, name)
            String.to_integer(n)
          end)
          |> MapSet.new()

        orphans =
          tenant
          |> Enum.filter(fn name ->
            [_, n] = Regex.run(~r/^gbrain-machine-(\d+)$/, name)
            not MapSet.member?(known, String.to_integer(n))
          end)

        missing =
          known
          |> MapSet.difference(live_ids)
          |> Enum.map(fn id -> %{name: "gbrain-machine-#{id}", machine_id: id} end)

        {:ok, %{orphans: orphans, missing: missing, unknown: unknown}}

      {:error, _} = err ->
        err
    end
  end

  @impl true
  def create_volume(name, opts \\ []) do
    volume = volume_name(name)
    labels = Keyword.get(opts, :labels, []) ++ [{"gbrain.kind", "volume"}]

    args =
      ["volume", "create"] ++
        label_flags(labels) ++
        [volume]

    with {:ok, _} <- cmd(args) do
      {:ok, %{id: volume}}
    end
  end

  @impl true
  def destroy_volume(volume_id, _opts \\ []) do
    case cmd(["volume", "rm", "-f", volume_id]) do
      {:ok, _} -> :ok
      {:error, output} -> if missing?(output), do: :ok, else: {:error, output}
    end
  end

  @impl true
  def update_volume(volume_id, _opts \\ []) when is_binary(volume_id) do
    # Docker dev has no snapshot concept — local volumes are
    # ephemeral, ride on the developer's disk, and don't get a
    # platform-managed snapshot policy. Return the no-op shape
    # so fleet-wide tasks behave the same against dev and Fly.
    {:ok, %{id: volume_id, retention_days: nil}}
  end

  @impl true
  def default_snapshot_retention_days, do: nil

  @impl true
  def create_machine(name, opts \\ []) do
    container = machine_name(name)

    image =
      case Keyword.get(opts, :image, @image) do
        "registry.fly.io/gbrain-runtime-" <> rest ->
          [runtime_id | _] = String.split(rest, ":", parts: 2)
          "gbrain-runtime-#{runtime_id}:dev"

        "registry.fly.io/" <> _ ->
          @image

        other ->
          other
      end

    host_port = host_port_for(name)
    notes_host_port = notes_host_port_for(name)
    volume = volume_name(name)
    env = Keyword.get(opts, :env, [])
    labels = Keyword.get(opts, :labels, []) ++ [{"gbrain.kind", "machine"}]

    # Translate Fly's resource fields to Docker's quota flags so dev
    # containers hit the same ceilings as production. Without this,
    # dev brains eat whatever Colima feels like giving them, masking
    # OOM and CPU pressure that bite the moment the same code runs on
    # Fly. `volume_gb` isn't translated — Docker's per-container
    # storage-size enforcement only works with the devicemapper driver,
    # which Colima/Mac doesn't use; the limit becomes a Fly-only
    # concern until someone wants to add a tmpfs-with-size workaround.
    cpu_flags = cpu_flags_for_size(Keyword.get(opts, :size))
    mem_flags = mem_flags_for_memory_mb(Keyword.get(opts, :memory_mb))
    kernel_flags = kernel_flags_for(opts, image)

    gateway_port_mapping = "127.0.0.1:#{host_port}:#{@gateway_port}"
    notes_port_mapping = "127.0.0.1:#{notes_host_port}:#{@notes_port}"

    args =
      ["run", "-d", "--name", container, "--restart", "unless-stopped"] ++
        cpu_flags ++
        mem_flags ++
        kernel_flags ++
        Enum.flat_map(env, fn {k, v} -> ["-e", "#{k}=#{v}"] end) ++
        label_flags(labels) ++
        ["-v", "#{volume}:/data", "-p", gateway_port_mapping, "-p", notes_port_mapping, image]

    case cmd(args) do
      {:ok, _container_id} ->
        {:ok, %{id: container, endpoint: %{host: "127.0.0.1", port: host_port}}}

      {:error, msg} = err ->
        if already_exists?(msg) do
          _ = start_machine(container)
          {:ok, %{id: container, endpoint: %{host: "127.0.0.1", port: host_port}}}
        else
          err
        end
    end
  end

  @impl true
  def start_machine(machine_id, _opts \\ []) do
    case cmd(["start", machine_id]) do
      {:ok, _} -> :ok
      err -> err
    end
  end

  @impl true
  def stop_machine(machine_id, _opts \\ []) do
    case cmd(["stop", machine_id]) do
      {:ok, _} -> :ok
      err -> err
    end
  end

  @impl true
  def restart_machine(machine_id, _opts \\ []) do
    case cmd(["restart", machine_id]) do
      {:ok, _} -> :ok
      err -> err
    end
  end

  @impl true
  def destroy_machine(machine_id, _opts \\ []) do
    case cmd(["rm", "-f", machine_id]) do
      {:ok, _} -> :ok
      {:error, output} -> if missing?(output), do: :ok, else: {:error, output}
    end
  end

  @impl true
  def get_status(machine_id, _opts \\ []) do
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
  def endpoint(name, _opts, port) when is_binary(name) and is_integer(port) do
    {:ok, %{host: "127.0.0.1", port: port_for(name, port)}}
  end

  # Per-(name, internal_port) host port. Today's adapter only
  # publishes 18789 (openclaw gateway / brain HTTP) and 18790 (notes);
  # this hash-based scheme keeps their published host ports stable +
  # distinct across containers and across the two known internal
  # ports. New internal ports get an offset slot so collisions stay
  # absent if/when the runtime images expose more services.
  defp port_for(name, 18_789), do: host_port_for(name)
  defp port_for(name, 18_790), do: notes_host_port_for(name)
  defp port_for(name, other), do: host_port_for(name) + 20_000 + rem(other, 1_000)

  @impl true
  def inspect_machine(machine_id, _opts \\ []) do
    case cmd(["inspect", machine_id]) do
      {:ok, output} ->
        case Jason.decode(output) do
          {:ok, [container | _]} ->
            {:ok, snapshot_from_container(container)}

          {:ok, _} ->
            {:error, "docker inspect returned no container"}

          {:error, reason} ->
            {:error, "docker inspect parse: #{inspect(reason)}"}
        end

      {:error, msg} ->
        if missing?(msg) do
          {:ok, %{state: :missing, restart_count: 0, events: [], image_ref: nil}}
        else
          {:error, msg}
        end
    end
  end

  defp snapshot_from_container(container) do
    state = container["State"] || %{}
    state_atom = parse_status(to_string(state["Status"] || ""))
    restart_count = state["RestartCount"] || 0
    exit_code = state["ExitCode"]
    oom = state["OOMKilled"] || false

    # `Config.Image` is the ref the container was created with
    # ("gbrain-runtime-openclaw:dev" — possibly mutable tag).
    # Top-level `Image` is the immutable image-ID Docker resolved
    # to (typically `sha256:...`); that's the actual bytes running.
    requested_image = container["Config"]["Image"] || container["Image"]
    actual_digest = container["Image"]

    events =
      []
      |> maybe_add_event("exit", state["FinishedAt"], exit_code, oom)
      |> maybe_add_event("start", state["StartedAt"], nil, false)
      |> Enum.reject(&is_nil/1)

    %{
      state: state_atom,
      restart_count: restart_count,
      events: events,
      image_ref: requested_image,
      image_digest: actual_digest,
      exit_code: exit_code,
      oom_killed: oom
    }
  end

  defp maybe_add_event(events, type, ts, exit_code, oom) when is_binary(ts) do
    case DateTime.from_iso8601(ts) do
      {:ok, dt, _} ->
        if zero_time?(dt) do
          events
        else
          [%{type: type, status: type, timestamp: dt, exit_code: exit_code, oom_killed: oom}] ++
            events
        end

      _ ->
        events
    end
  end

  defp maybe_add_event(events, _type, _ts, _exit_code, _oom), do: events

  defp zero_time?(%DateTime{year: 1}), do: true
  defp zero_time?(_), do: false

  @impl true
  def machine_health(machine_id, _opts \\ []) do
    case cmd(["inspect", "--format", "{{json .State.Health}}", machine_id]) do
      {:ok, "null\n"} ->
        {:ok, :unknown}

      {:ok, output} ->
        case Jason.decode(String.trim(output)) do
          {:ok, %{"Status" => status}} -> {:ok, parse_health_status(status)}
          {:ok, nil} -> {:ok, :unknown}
          {:ok, _} -> {:ok, :unknown}
          {:error, _} -> {:error, "docker inspect health parse failed: #{inspect(output)}"}
        end

      {:error, msg} ->
        if missing?(msg), do: {:ok, :unknown}, else: {:error, msg}
    end
  end

  defp parse_health_status("healthy"), do: :healthy
  defp parse_health_status("unhealthy"), do: :unhealthy
  defp parse_health_status("starting"), do: :starting
  defp parse_health_status(_), do: :unknown

  @impl true
  def exec(machine_id, exec_cmd, opts \\ []) when is_list(exec_cmd) do
    as = Keyword.get(opts, :as, :gbrain)
    exec_args = exec_args_for(machine_id, as) ++ exec_cmd

    case cmd(exec_args) do
      {:ok, output} -> {:ok, output}
      err -> err
    end
  end

  # Build the `docker exec` prefix for the requested identity. Docker
  # does have a native `--user`/`--workdir` so we set both directly
  # rather than wrapping in `runuser`/`sudo` (cheaper, clearer).
  #
  # See `GBrain.Infra.Adapters.Fly.wrap_exec/2` for the Fly equivalent
  # and the rationale behind the four identities (issue #263).
  @spec exec_args_for(String.t(), :platform | :tenant | :root | :gbrain) :: [String.t()]
  def exec_args_for(machine_id, :platform) do
    ["exec", "--user", "platform", "--env", "HOME=/data/platform", machine_id]
  end

  def exec_args_for(machine_id, :tenant) do
    ["exec", "--user", "tenant", "--env", "HOME=/data/tenant", machine_id]
  end

  def exec_args_for(machine_id, :root) do
    ["exec", "--user", "root", machine_id]
  end

  def exec_args_for(machine_id, :gbrain) do
    # Legacy v1 brains: single `gbrain` user, HOME defaults to /data
    # via the Dockerfile's `ENV HOME=/data`. Docker preserves the
    # image-baked ENV on exec (unlike Fly's runuser path, which
    # resets HOME), so no explicit --env is needed here.
    ["exec", "--user", "gbrain", machine_id]
  end

  @impl true
  def find_machine_for_volume(_volume_id, _opts), do: {:error, :not_supported}

  # ---------------------------------------------------------------------
  # Name helpers (public for tests & introspection)
  # ---------------------------------------------------------------------

  @spec machine_name(name()) :: String.t()
  def machine_name(name), do: "gbrain-" <> name

  @spec volume_name(name()) :: String.t()
  def volume_name(name), do: "gbrain-" <> name

  @spec host_port_for(name()) :: pos_integer()
  def host_port_for(name) do
    <<hash::32, _::binary>> = :crypto.hash(:sha256, name)
    @port_base + rem(hash, @port_span)
  end

  @spec notes_host_port_for(name()) :: pos_integer()
  def notes_host_port_for(name), do: host_port_for(name) + @notes_port_offset

  @doc false
  # Resolve the runtime's kernel posture from the image ref and
  # emit the matching `--cap-drop` / `--cap-add` / `--security-opt`
  # flags. The posture is per-runtime (see `GBrain.Infra.KernelPosture`);
  # this is the dev-side application path. The Fly adapter applies
  # the same posture via its create-machine body (documented no-op
  # today; see `KernelPosture.for_fly/2`).
  #
  # Falls back to a deny-nothing argv if the image ref doesn't
  # match a known runtime. Production callers route a real ref
  # through; ad-hoc `docker run` invocations from tests / scripts
  # that pass a bare image get an unhardened run, matching their
  # pre-#253 behavior.
  @spec kernel_flags_for(keyword(), String.t()) :: [String.t()]
  def kernel_flags_for(opts, image) do
    runtime_id = opts[:runtime_id] || KernelPosture.runtime_id_from_image(image)

    case runtime_id do
      nil ->
        []

      id ->
        KernelPosture.for_docker(KernelPosture.for_runtime!(id))
    end
  end

  @doc false
  # Translate Fly's `size:` (e.g. `"shared-cpu-2x"`, `"performance-4x"`,
  # bare `"2"`) into Docker's `--cpus N` quota. Public-ish (def @doc
  # false) so the unit tests can exercise the parser without spinning
  # up a real `docker run`. Returns [] for nil / garbage / zero so an
  # unset size on dev silently falls back to "no CPU cap" rather than
  # failing the run.
  @spec cpu_flags_for_size(String.t() | nil) :: [String.t()]
  def cpu_flags_for_size(nil), do: []

  def cpu_flags_for_size(size) when is_binary(size) do
    with [_, n_str] <- Regex.run(~r/^(?:shared-cpu-|performance-)?(\d+)x?$/, size),
         {n, ""} when n > 0 <- Integer.parse(n_str) do
      ["--cpus", Integer.to_string(n)]
    else
      _ -> []
    end
  end

  def cpu_flags_for_size(_), do: []

  @doc false
  # Translate Fly's `memory_mb:` integer into Docker's `--memory Nm`
  # hard limit. Hits the OOM-killer inside the container at the limit
  # — that's the point: same kill behavior as Fly's memory cap, in dev.
  @spec mem_flags_for_memory_mb(integer() | nil) :: [String.t()]
  def mem_flags_for_memory_mb(mb) when is_integer(mb) and mb > 0,
    do: ["--memory", "#{mb}m"]

  def mem_flags_for_memory_mb(_), do: []

  # ---------------------------------------------------------------------
  # Internals
  # ---------------------------------------------------------------------

  defp label_flags(labels) do
    Enum.flat_map(labels, fn {k, v} -> ["--label", "#{k}=#{v}"] end)
  end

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

  defp missing?(msg),
    do:
      String.contains?(msg, "No such container") or
        String.contains?(msg, "No such volume") or
        String.contains?(msg, "no such object") or
        (String.contains?(msg, "is in use") == false and
           (String.contains?(msg, "not found") or String.contains?(msg, "does not exist")))

  defp cmd(args) do
    runner = Application.get_env(:gbrain, :docker_runner, &default_runner/1)
    runner.(args)
  end

  defp default_runner(args) do
    case System.cmd("docker", args, stderr_to_stdout: true) do
      {output, 0} -> {:ok, output}
      {output, _} -> {:error, output}
    end
  end
end
