defmodule GBrain.Memories.Pairing do
  @moduledoc """
  Bootstrap-token dance that mints a long-lived OAuth client on the
  upstream gbrain instance and stores its credentials on
  `memory_machines`.

  Upstream gbrain prints a fresh bootstrap token to stderr on every
  `gbrain serve --http` start. We tee that stderr into
  `/data/.gbrain/serve.log` from supervisord, then this module:

    1. Reads the log file via the adapter's `exec` callback.
    2. Regex-extracts the bootstrap token (split across two box-drawn
       lines in the upstream banner).
    3. POSTs to `/admin/api/issue-magic-link` with the token to mint a
       one-time magic-link URL.
    4. GETs the URL to claim the resulting `gbrain_admin` cookie.
    5. POSTs to `/admin/api/register-client` with the cookie to mint
       OAuth `client_credentials` named "mothership".
    6. Persists `client_id` + encrypted `client_secret` on
       `memory_machines.internal_client_*`.

  Idempotent: if the machine row already has `internal_client_id`,
  this is a no-op. Bootstrap tokens regenerate on every container
  restart but the OAuth client persists in upstream's
  `oauth_clients` table, so we only ever do this dance once.
  """

  require Logger

  alias GBrain.Memories
  alias GBrain.Memories.{Memory, Machine}
  alias GBrain.Repo
  alias GBrain.Infra.MachineAdapter

  @poll_attempts 30
  @poll_delay_ms 1_000

  @doc """
  Idempotent: noop if the machine already has `internal_client_id`.
  Otherwise runs the full pairing dance.
  """
  @spec ensure_paired(Memory.t()) :: :ok | {:error, term()}
  def ensure_paired(%Memory{} = memory) do
    case Memories.current_machine(memory) do
      nil ->
        {:error, :no_machine}

      %Machine{internal_client_id: id} when is_binary(id) and id != "" ->
        :ok

      %Machine{} = machine ->
        run(memory, machine)
    end
  end

  defp run(%Memory{} = memory, %Machine{} = machine) do
    adapter = MachineAdapter.adapter()

    with {:ok, base_url} <- machine_base_url(adapter, memory),
         :ok <- wait_for_health(base_url),
         {:ok, bootstrap_token} <- read_bootstrap_token(adapter, machine, memory),
         {:ok, magic_url} <- issue_magic_link(base_url, bootstrap_token),
         {:ok, nonce} <- extract_magic_link_nonce(magic_url),
         {:ok, cookie} <- consume_magic_link(base_url, nonce),
         {:ok, %{client_id: cid, client_secret: csec}} <- register_client(base_url, cookie),
         {:ok, _machine} <- persist_credentials(machine, cid, csec) do
      Logger.info("[memories.pairing] memory ##{memory.id} paired (client_id=#{cid})")
      :ok
    end
  end

  # The URL upstream returns is `${publicUrl}/admin/auth/<nonce>`.
  # `publicUrl` is what we stamped via PUBLIC_URL — in production it
  # matches what callers reach us at, but in dev the in-container view
  # of "where am I" differs from "where the mothership reaches me on
  # the host" (loopback port mapping). Extract the nonce so we can
  # redeem against the URL the mothership actually has open.
  defp extract_magic_link_nonce(url) do
    case Regex.run(~r{/admin/auth/([0-9a-f]+)}, url) do
      [_, nonce] -> {:ok, nonce}
      _ -> {:error, {:bad_magic_link_url, url}}
    end
  end

  defp machine_base_url(adapter, %Memory{} = memory) do
    name = Memories.adapter_name(memory)
    tenant_opts = adapter.per_call_opts(memory.id)

    case adapter.endpoint_for(name, tenant_opts) do
      {:ok, %{host: host, port: port}} -> {:ok, "http://#{host}:#{port}"}
      err -> err
    end
  end

  defp wait_for_health(base_url, attempts \\ @poll_attempts)

  defp wait_for_health(_base_url, 0), do: {:error, :health_timeout}

  defp wait_for_health(base_url, attempts) do
    case Req.get(url: "#{base_url}/health", retry: false, receive_timeout: 2_000) do
      {:ok, %Req.Response{status: 200}} ->
        :ok

      _ ->
        Process.sleep(@poll_delay_ms)
        wait_for_health(base_url, attempts - 1)
    end
  end

  defp read_bootstrap_token(adapter, %Machine{external_id: external_id}, %Memory{} = memory)
       when is_binary(external_id) do
    tenant_opts = adapter.per_call_opts(memory.id)

    case adapter.exec(external_id, ["cat", "/data/.gbrain/serve.log"], tenant_opts) do
      {:ok, log} -> __MODULE__.extract_bootstrap_token(log)
      err -> err
    end
  end

  defp read_bootstrap_token(_adapter, _machine, _memory), do: {:error, :no_external_id}

  # Upstream banner shape (see garrytan/gbrain
  # /src/commands/serve-http.ts:993-994):
  #
  #   ║  Admin Token (paste into /admin login):              ║
  #   ║  <50 hex chars>                                      ║
  #   ║  <14 hex chars>                                      ║
  #
  # 64 hex chars total, split 50 + 14. Concatenate.
  @doc false
  def extract_bootstrap_token(log) do
    case Regex.run(~r/Admin Token.*?\n.*?║\s+([0-9a-f]+)\s+║.*?\n.*?║\s+([0-9a-f]+)\s+║/s, log) do
      [_, part1, part2] ->
        token = part1 <> part2

        if String.length(token) == 64,
          do: {:ok, token},
          else: {:error, {:bad_token_length, byte_size(token)}}

      _ ->
        {:error, :bootstrap_token_not_found}
    end
  end

  defp issue_magic_link(base_url, bootstrap_token) do
    case Req.post(
           url: "#{base_url}/admin/api/issue-magic-link",
           headers: [{"authorization", "Bearer #{bootstrap_token}"}],
           json: %{},
           receive_timeout: 5_000
         ) do
      {:ok, %Req.Response{status: 200, body: %{"url" => url}}} ->
        {:ok, url}

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:magic_link_failed, status, body}}

      {:error, reason} ->
        {:error, {:magic_link_request, reason}}
    end
  end

  defp consume_magic_link(base_url, nonce) do
    # Magic-link redemption is a GET that 302s and sets gbrain_admin cookie.
    # `redirect: false` keeps us on the 302 so we can pull the cookie out
    # of `Set-Cookie` before the redirect chain consumes it.
    case Req.get(url: "#{base_url}/admin/auth/#{nonce}", redirect: false, receive_timeout: 5_000) do
      {:ok, %Req.Response{status: 302, headers: headers}} ->
        case extract_cookie(headers, "gbrain_admin") do
          nil -> {:error, :no_admin_cookie}
          cookie -> {:ok, cookie}
        end

      {:ok, %Req.Response{status: status}} ->
        {:error, {:magic_link_redeem_failed, status}}

      {:error, reason} ->
        {:error, {:magic_link_redeem_request, reason}}
    end
  end

  # Req normalizes response headers to a `%{name => [values]}` map with
  # downcased string keys (Req >= 0.4). Older shapes (list of tuples)
  # are kept as a fallback.
  defp extract_cookie(headers, name) do
    headers
    |> get_set_cookies()
    |> Enum.find_value(fn cookie_str ->
      case Regex.run(~r/^#{Regex.escape(name)}=([^;]+)/, cookie_str) do
        [_, value] -> "#{name}=#{value}"
        _ -> nil
      end
    end)
  end

  defp get_set_cookies(headers) when is_map(headers) do
    headers
    |> Map.get("set-cookie", [])
    |> List.wrap()
  end

  defp get_set_cookies(headers) when is_list(headers) do
    Enum.flat_map(headers, fn
      {"set-cookie", values} when is_list(values) -> values
      {"set-cookie", value} -> [value]
      _ -> []
    end)
  end

  defp get_set_cookies(_), do: []

  defp register_client(base_url, cookie) do
    case Req.post(
           url: "#{base_url}/admin/api/register-client",
           headers: [{"cookie", cookie}],
           json: %{name: "mothership", scopes: "read write"},
           receive_timeout: 5_000
         ) do
      {:ok,
       %Req.Response{
         status: 200,
         body: %{"clientId" => client_id, "clientSecret" => client_secret}
       }} ->
        {:ok, %{client_id: client_id, client_secret: client_secret}}

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:register_client_failed, status, body}}

      {:error, reason} ->
        {:error, {:register_client_request, reason}}
    end
  end

  defp persist_credentials(%Machine{} = machine, client_id, client_secret) do
    machine
    |> Machine.internal_client_changeset(%{
      internal_client_id: client_id,
      internal_client_secret_enc: client_secret
    })
    |> Repo.update()
  end
end
