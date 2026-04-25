defmodule GStack.Infra.Adapters.Fly do
  @moduledoc """
  Fly Machines API adapter. One Fly app holds many tenant Machines;
  each brain gets its own Machine + Volume.

  Configuration (`config :gstack, :fly`):
    * `:app_name`  — the Fly app holding all brain machines (e.g.,
      `"gbrain-tenants-staging"`)
    * `:api_token` — `FLY_API_TOKEN`-equivalent secret
    * `:region`    — default region for new machines (e.g., `"iad"`)
    * `:image`     — container image for new machines (e.g.,
      `"registry.fly.io/gbrain-runtime:<sha>"`)
    * `:volume_size_gb` — default volume size (default: 1)
    * `:cpu_kind`  — `"shared"` or `"performance"` (default: `"shared"`)
    * `:cpus`      — vCPU count (default: 1)
    * `:memory_mb` — RAM (default: 1024)

  Endpoint conventions:
    * Machine private host: `<machine_id>.vm.<app>.internal`
    * Machine `endpoint.port` is fixed at 8787 (matches Docker adapter
      and the runtime image).
  """

  @behaviour GStack.Infra.MachineAdapter

  @api_base "https://api.machines.dev/v1"
  @runtime_port 8787

  # ── MachineAdapter callbacks ────────────────────────────────────

  @impl true
  def create_volume(slug, opts \\ []) do
    body = %{
      "name" => volume_name(slug),
      "region" => opts[:region] || config(:region, "iad"),
      "size_gb" => opts[:size_gb] || config(:volume_size_gb, 1)
    }

    case post("/apps/#{app()}/volumes", body) do
      {:ok, %{"id" => id}} -> {:ok, %{id: id}}
      {:error, _} = err -> err
    end
  end

  @impl true
  def destroy_volume(volume_id) when is_binary(volume_id) do
    case delete("/apps/#{app()}/volumes/#{volume_id}") do
      {:ok, _} -> :ok
      {:error, %{status: 404}} -> :ok
      {:error, _} = err -> err
    end
  end

  @impl true
  def create_machine(slug, opts \\ []) do
    image = opts[:image] || config(:image) || raise "Fly adapter: :image config required"
    env = opts[:env] || []
    volume_id = opts[:volume_id]
    region = opts[:region] || config(:region, "iad")

    config_block = %{
      "image" => image,
      "env" => env_to_map(env),
      "services" => [
        %{
          "ports" => [%{"port" => @runtime_port}],
          "protocol" => "tcp",
          "internal_port" => @runtime_port
        }
      ],
      "guest" => %{
        "cpu_kind" => config(:cpu_kind, "shared"),
        "cpus" => config(:cpus, 1),
        "memory_mb" => config(:memory_mb, 1024)
      }
    }

    config_block =
      if volume_id do
        Map.put(config_block, "mounts", [%{"volume" => volume_id, "path" => "/data"}])
      else
        config_block
      end

    body = %{
      "name" => machine_name(slug),
      "region" => region,
      "config" => config_block
    }

    case post("/apps/#{app()}/machines", body) do
      {:ok, %{"id" => id}} ->
        host = "#{id}.vm.#{app()}.internal"
        {:ok, %{id: id, endpoint: %{host: host, port: @runtime_port}}}

      {:error, _} = err ->
        err
    end
  end

  @impl true
  def start_machine(machine_id) do
    simple_action_post("/apps/#{app()}/machines/#{machine_id}/start")
  end

  @impl true
  def stop_machine(machine_id) do
    simple_action_post("/apps/#{app()}/machines/#{machine_id}/stop")
  end

  @impl true
  def restart_machine(machine_id) do
    simple_action_post("/apps/#{app()}/machines/#{machine_id}/restart")
  end

  @impl true
  def destroy_machine(machine_id) do
    case delete("/apps/#{app()}/machines/#{machine_id}?force=true") do
      {:ok, _} -> :ok
      {:error, %{status: 404}} -> :ok
      {:error, _} = err -> err
    end
  end

  @impl true
  def get_status(machine_id) do
    case get("/apps/#{app()}/machines/#{machine_id}") do
      {:ok, %{"state" => state}} ->
        {:ok, parse_state(state)}

      {:error, %{status: 404}} ->
        {:ok, :missing}

      {:error, _} = err ->
        err
    end
  end

  @impl true
  def exec(machine_id, cmd) when is_list(cmd) do
    body = %{"command" => cmd}

    case post("/apps/#{app()}/machines/#{machine_id}/exec", body) do
      {:ok, %{"stdout" => stdout, "stderr" => stderr, "exit_code" => 0}} ->
        {:ok, [stdout, stderr] |> Enum.reject(&(&1 in [nil, ""])) |> Enum.join("")}

      {:ok, %{"stdout" => stdout, "stderr" => stderr, "exit_code" => code}} ->
        {:error, "exit #{code}: #{stderr || stdout}"}

      {:ok, body} ->
        {:error, "unexpected exec response: #{inspect(body)}"}

      {:error, _} = err ->
        err
    end
  end

  # ── Naming helpers ──────────────────────────────────────────────

  @spec machine_name(String.t()) :: String.t()
  def machine_name(slug), do: "gbrain-" <> slug

  @spec volume_name(String.t()) :: String.t()
  def volume_name(slug), do: "gbrain_" <> String.replace(slug, "-", "_")

  # ── Internals ───────────────────────────────────────────────────

  defp parse_state("started"), do: :started
  defp parse_state("starting"), do: :started
  defp parse_state("stopped"), do: :stopped
  defp parse_state("destroyed"), do: :missing
  defp parse_state("destroying"), do: :missing
  defp parse_state(_), do: :failed

  defp env_to_map(env) when is_list(env) do
    Enum.into(env, %{}, fn
      {k, v} -> {to_string(k), to_string(v)}
      [k, v] -> {to_string(k), to_string(v)}
    end)
  end

  defp simple_action_post(path) do
    case post(path, %{}) do
      {:ok, _} -> :ok
      {:error, %{status: 404}} -> {:error, :missing}
      {:error, _} = err -> err
    end
  end

  defp post(path, body) do
    Req.post("#{@api_base}#{path}", json: body, headers: headers())
    |> handle()
  end

  defp delete(path) do
    Req.delete("#{@api_base}#{path}", headers: headers())
    |> handle()
  end

  defp get(path) do
    Req.get("#{@api_base}#{path}", headers: headers())
    |> handle()
  end

  defp handle({:ok, %{status: status, body: body}}) when status in 200..299 do
    {:ok, body}
  end

  defp handle({:ok, %{status: status, body: body}}) do
    {:error, %{status: status, body: body}}
  end

  defp handle({:error, reason}), do: {:error, reason}

  defp headers do
    [
      {"authorization", "Bearer #{api_token()}"},
      {"content-type", "application/json"}
    ]
  end

  defp app do
    config(:app_name) || raise "Fly adapter: :app_name config required"
  end

  defp api_token do
    config(:api_token) || raise "Fly adapter: :api_token config required (FLY_API_TOKEN)"
  end

  defp config(key, default \\ nil) do
    Application.get_env(:gstack, :fly, []) |> Keyword.get(key, default)
  end
end
