defmodule GBrain.Infra.Adapters.Docker do
  @moduledoc """
  Docker implementation of `GBrain.Infra.MachineAdapter`. Used for local
  development. Shells out to the `docker` CLI.

  * "Machine" = a container named `gbrain-<name>`
  * "Volume" = a docker named volume `gbrain-<name>`
  * Each brain gets a host port from a small range (18000-18999)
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

  @image "gbrain-runtime:dev"
  @port_base 18_000
  @port_span 1_000

  # Inside-container port the openclaw gateway listens on. Host-side
  # port-map binds to host loopback (`127.0.0.1:<host_port>`), so other
  # tenants on the same docker host can't reach it.
  # See docs/plans/harness-control-channel.md → transport table.
  @gateway_port 18_789

  # Inside-container port the openclaw-to-gbrain-host plugin's notes
  # HTTP server listens on. Mapped to a separate host port (gateway
  # port + `@notes_port_offset`) so the mothership can reach both
  # endpoints over loopback. The +10_000 offset puts notes in the
  # 28000-28999 range, well clear of the 18000-18999 gateway range
  # — no collision possible regardless of brain count.
  @notes_port 18_790
  @notes_port_offset 10_000

  @type name :: String.t()

  # ---------------------------------------------------------------------
  # Public API
  # ---------------------------------------------------------------------

  # Docker has no "app" concept — everything's a container on the
  # host. `ensure_app`/`destroy_app` are no-ops here; they exist on
  # the behaviour for the Fly adapter to use for per-tenant app
  # lifecycle.
  @impl true
  def ensure_app(_harness_id), do: :ok

  @impl true
  def destroy_app(_harness_id), do: :ok

  # Docker has no "org" concept. Drift checks are a Fly-only feature;
  # returning [] makes the janitor a no-op in dev.
  @impl true
  def list_org_apps, do: {:ok, []}

  # Docker calls don't need any per-tenant opts — there's no
  # multi-app namespace to scope to.
  @impl true
  def per_call_opts(_harness_id), do: []

  # Drift is a fleet-wide concept; Docker dev runs one host with
  # locally-named containers. Always-applicable answer: `:not_applicable`.
  @impl true
  def audit_drift(_known_harness_ids), do: {:ok, :not_applicable}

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
  def create_machine(name, opts \\ []) do
    container = machine_name(name)
    # Plans declare a Fly registry image (e.g.
    # `registry.fly.io/gbrain-runtime-<id>:<tag>`) for production;
    # locally we don't have creds for that registry, so swap to the
    # built-on-this-machine `gbrain-runtime-<id>:dev` tag. With multiple
    # runtimes (`openclaw`, `gbrain`, …) we MUST keep the runtime id in
    # the local tag — the legacy single `gbrain-runtime:dev` tag is
    # last-build-wins and would silently boot the wrong image when more
    # than one runtime exists.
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

    # Map host ports → container's openclaw gateway + notes HTTP
    # server. Both bound to host loopback so other tenants on the
    # same docker host can't reach them — this is the dev equivalent
    # of Fly's 6PN private addressing.
    gateway_port_mapping = "127.0.0.1:#{host_port}:#{@gateway_port}"
    notes_port_mapping = "127.0.0.1:#{notes_host_port}:#{@notes_port}"

    args =
      ["run", "-d", "--name", container, "--restart", "unless-stopped"] ++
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
  def endpoint_for(name, _opts \\ []) do
    {:ok, %{host: "127.0.0.1", port: host_port_for(name)}}
  end

  @impl true
  def notes_endpoint_for(name, _opts \\ []) do
    {:ok, %{host: "127.0.0.1", port: notes_host_port_for(name)}}
  end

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

  # `docker inspect` returns a list with a single object. We pull the
  # state + restart count straight off `State`. Docker doesn't keep a
  # typed event log on the container record, so events is one
  # synthetic entry per known transition (current state, last finish,
  # last start) — enough to render in the diagnostic UI without
  # pretending we have richer data than Docker exposes.
  defp snapshot_from_container(container) do
    state = container["State"] || %{}
    state_atom = parse_status(to_string(state["Status"] || ""))
    restart_count = state["RestartCount"] || 0
    exit_code = state["ExitCode"]
    oom = state["OOMKilled"] || false
    image_ref = container["Config"]["Image"] || container["Image"]

    events =
      []
      |> maybe_add_event("exit", state["FinishedAt"], exit_code, oom)
      |> maybe_add_event("start", state["StartedAt"], nil, false)
      |> Enum.reject(&is_nil/1)

    %{
      state: state_atom,
      restart_count: restart_count,
      events: events,
      image_ref: image_ref,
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

  # Docker stamps "0001-01-01T00:00:00Z" on transitions that haven't
  # happened yet (e.g. FinishedAt for a still-running container). We
  # drop those rather than render misleading "exited at year 1" lines.
  defp zero_time?(%DateTime{year: 1}), do: true
  defp zero_time?(_), do: false

  @impl true
  def machine_health(machine_id, _opts \\ []) do
    case cmd(["inspect", "--format", "{{json .State.Health}}", machine_id]) do
      {:ok, "null\n"} ->
        # Container exists but has no HEALTHCHECK directive in its
        # image. Surface as :unknown so `mix gbrain.brain.info` can
        # flag the missing directive rather than silently treating
        # the container as healthy.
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

  # Docker's `.State.Health.Status` is one of:
  #   "starting" — within --start-period (boot grace)
  #   "healthy"  — HEALTHCHECK CMD passed within --retries
  #   "unhealthy" — HEALTHCHECK CMD failed past --retries
  # Anything else is treated as :unknown.
  defp parse_health_status("healthy"), do: :healthy
  defp parse_health_status("unhealthy"), do: :unhealthy
  defp parse_health_status("starting"), do: :starting
  defp parse_health_status(_), do: :unknown

  @impl true
  def exec(machine_id, exec_cmd, _opts \\ []) when is_list(exec_cmd) do
    # `--user gbrain` so anything invoked from the mothership runs
    # under the same uid as the supervised workload. Without this,
    # `docker exec` defaults to root and *writes* it leaves on the
    # tenant volume (e.g. openclaw creating `/data/.openclaw/identity`
    # during the readiness probe) end up root-owned, locking out
    # subsequent gbrain writes. We hit this as a flake in the
    # contract test suite — the readiness probe raced the
    # entrypoint's `runuser` block and pre-created /data/.openclaw
    # as root.
    case cmd(["exec", "--user", "gbrain", machine_id] ++ exec_cmd) do
      {:ok, output} -> {:ok, output}
      err -> err
    end
  end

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

  # ---------------------------------------------------------------------
  # Internals
  # ---------------------------------------------------------------------

  # `docker run` and `docker volume create` accept any number of
  # `--label key=value` pairs. Atom keys/values are coerced to strings.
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
