defmodule GBrain.Infra.GBrain do
  @moduledoc """
  Higher-level orchestration over a `MachineAdapter`. Idempotent — every
  op is safe to re-run if an earlier attempt died mid-way.

  Called by Oban jobs (`ProvisionJob`, `TeardownJob`, `HealthCheckJob`).
  Never called directly from LiveViews.

  Note: gbrain has no HTTP server. Readiness is determined by running
  `gbrain doctor --fast --json` inside the tenant container and checking
  the result — we exec our way into the machine rather than probing an
  endpoint.
  """

  alias GBrain.Infra.MachineAdapter

  @default_image "gbrain-runtime:dev"

  @type provision_result :: %{
          machine_id: String.t(),
          volume_id: String.t(),
          host: String.t(),
          port: pos_integer()
        }

  @doc """
  End-to-end provision: volume → machine → wait for `gbrain doctor` to pass.
  The container's entrypoint handles `gbrain init` itself, so this function
  just has to get the machine up and confirm the brain is healthy.
  """
  @spec provision(String.t(), keyword()) :: {:ok, provision_result()} | {:error, term()}
  def provision(slug, opts \\ []) when is_binary(slug) do
    adapter = adapter(opts)
    image = Keyword.get(opts, :image, @default_image)
    health_timeout = Keyword.get(opts, :health_timeout_ms, 120_000)

    sleep =
      Keyword.get(opts, :sleep) ||
        Application.get_env(:gbrain, :gbrain_sleep, &Process.sleep/1)

    env = Keyword.get(opts, :env, [])
    on_progress = Keyword.get(opts, :on_progress, fn _step -> :ok end)

    on_progress.(:creating_storage)

    with {:ok, %{id: volume_id}} <- adapter.create_volume(slug),
         _ = on_progress.(:starting_machine),
         {:ok, %{id: machine_id, endpoint: endpoint}} <-
           adapter.create_machine(slug, image: image, env: env),
         _ = on_progress.(:booting),
         :ok <- wait_for_healthy(adapter, machine_id, health_timeout, sleep) do
      {:ok,
       %{
         machine_id: machine_id,
         volume_id: volume_id,
         host: endpoint.host,
         port: endpoint.port
       }}
    end
  end

  @doc """
  Safely tear down a tenant. Missing resources are not errors — teardown
  of an already-gone tenant is a no-op.
  """
  @spec teardown(String.t() | nil, String.t() | nil, keyword()) :: :ok | {:error, term()}
  def teardown(machine_id, volume_id, opts \\ []) do
    adapter = adapter(opts)
    _ = if machine_id, do: adapter.destroy_machine(machine_id)
    _ = if volume_id, do: adapter.destroy_volume(volume_id)
    :ok
  end

  @doc "Ask the platform for its view of the machine (started/stopped/failed/missing)."
  @spec status(String.t(), keyword()) ::
          {:ok, :started | :stopped | :failed | :missing} | {:error, term()}
  def status(machine_id, opts \\ []) do
    adapter(opts).get_status(machine_id)
  end

  @doc """
  Run `gbrain doctor --fast --json` inside the machine. Returns the parsed
  JSON report. This is the canonical "is the brain healthy?" check — use
  `healthy?/2` if you only care about pass/fail.
  """
  @spec doctor(String.t(), keyword()) :: {:ok, map()} | {:error, term()}
  def doctor(machine_id, opts \\ []) do
    with {:ok, raw} <- adapter(opts).exec(machine_id, ["gbrain", "doctor", "--fast", "--json"]),
         {:ok, decoded} <- Jason.decode(raw) do
      {:ok, decoded}
    end
  end

  @doc "Returns true iff the last `gbrain doctor` says the brain is healthy."
  @spec healthy?(String.t(), keyword()) :: boolean()
  def healthy?(machine_id, opts \\ []) do
    case doctor(machine_id, opts) do
      {:ok, report} -> brain_ok?(report)
      _ -> false
    end
  end

  @doc """
  Run an arbitrary gbrain command inside a tenant container. This is the
  primitive the LiveView UI uses to drive gbrain on behalf of a non-CLI user.
  """
  @spec run(String.t(), [String.t()], keyword()) :: {:ok, String.t()} | {:error, term()}
  def run(machine_id, args, opts \\ []) when is_list(args) do
    adapter(opts).exec(machine_id, ["gbrain" | args])
  end

  @doc """
  Ask the openclaw agent running inside a tenant container a question and
  return its synthesized reply. The agent has access to gbrain pages via an
  MCP bridge configured at container boot.

  Retries once on transient adapter errors before giving up.
  """
  @spec ask(String.t(), String.t(), keyword()) :: {:ok, String.t()} | {:error, term()}
  def ask(machine_id, message, opts \\ []) when is_binary(machine_id) and is_binary(message) do
    timeout_s =
      Keyword.get(opts, :timeout_seconds) ||
        get_in(Application.get_env(:gbrain, :openclaw, []), [:timeout_seconds]) || 120

    # No --local flag: routes through the supervisord-managed `openclaw
    # gateway` process inside the container. That warm process already has
    # plugins loaded, MCP servers mounted, and auth resolved, so we skip
    # the ~8s cold start `--local` would pay on every call.
    argv = [
      "openclaw",
      "agent",
      "--agent",
      "main",
      "--thinking",
      "minimal",
      "--timeout",
      Integer.to_string(timeout_s),
      "-m",
      message
    ]

    adapter = adapter(opts)

    backoff_ms =
      Keyword.get(opts, :retry_backoff_ms) ||
        get_in(Application.get_env(:gbrain, :openclaw, []), [:retry_backoff_ms]) || 1_000

    sleep = Keyword.get(opts, :sleep, &Process.sleep/1)

    case adapter.exec(machine_id, argv) do
      {:ok, output} ->
        {:ok, String.trim(output)}

      {:error, _reason} = first_err ->
        # Wait before retry so supervisord has a chance to finish restarting
        # a crashed gateway (startsecs=3) before we knock on the port again.
        sleep.(backoff_ms)

        case adapter.exec(machine_id, argv) do
          {:ok, output} -> {:ok, String.trim(output)}
          {:error, _} -> first_err
        end
    end
  end

  @doc """
  Start a supervisor-managed daemon inside the container (autopilot, gateway).
  Called by the UI once the user configures the prerequisite (a repo for
  autopilot; a messaging channel for gateway).
  """
  @spec start_daemon(String.t(), :autopilot | :gateway, keyword()) ::
          {:ok, String.t()} | {:error, term()}
  def start_daemon(machine_id, name, opts \\ []) when name in [:autopilot, :gateway] do
    adapter(opts).exec(machine_id, ["supervisorctl", "start", Atom.to_string(name)])
  end

  @doc "Stop a supervisor-managed daemon (autopilot, gateway)."
  @spec stop_daemon(String.t(), :autopilot | :gateway, keyword()) ::
          {:ok, String.t()} | {:error, term()}
  def stop_daemon(machine_id, name, opts \\ []) when name in [:autopilot, :gateway] do
    adapter(opts).exec(machine_id, ["supervisorctl", "stop", Atom.to_string(name)])
  end

  # ---------------------------------------------------------------------
  # Internals
  # ---------------------------------------------------------------------

  defp adapter(opts),
    do: Keyword.get(opts, :adapter) || MachineAdapter.adapter()

  defp wait_for_healthy(adapter, machine_id, timeout_ms, sleep) do
    deadline = System.monotonic_time(:millisecond) + timeout_ms
    do_wait(adapter, machine_id, deadline, sleep)
  end

  defp do_wait(adapter, machine_id, deadline, sleep) do
    cond do
      System.monotonic_time(:millisecond) > deadline ->
        {:error, :health_timeout}

      healthy_check(adapter, machine_id) ->
        :ok

      true ->
        sleep.(1_000)
        do_wait(adapter, machine_id, deadline, sleep)
    end
  end

  defp healthy_check(adapter, machine_id) do
    with {:ok, :started} <- adapter.get_status(machine_id),
         {:ok, raw} <- adapter.exec(machine_id, ["gbrain", "doctor", "--fast", "--json"]),
         {:ok, report} <- Jason.decode(raw) do
      brain_ok?(report)
    else
      _ -> false
    end
  end

  # gbrain doctor --json shape (schema_version 2):
  # %{"status" => "ok"|"warnings"|"error"|"critical", "health_score" => int, ...}
  # Warnings are expected on a freshly-provisioned tenant (no skills, no repo).
  defp brain_ok?(%{"status" => status}) when status in ["ok", "warnings"], do: true
  defp brain_ok?(%{"ok" => true}), do: true
  defp brain_ok?(_), do: false
end
