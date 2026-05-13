defmodule GBrain.Memories.Pairing do
  @moduledoc """
  Bootstrap-token dance that mints a long-lived OAuth client on the
  upstream gbrain instance and stores its credentials on `memories`.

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
       `memories.internal_client_*`.

  Idempotent: if the memory row already has `internal_client_id`,
  this is a no-op. Bootstrap tokens regenerate on every container
  restart but the OAuth client persists in upstream's
  `oauth_clients` table, so we only ever do this dance once.
  """

  require Logger

  alias GBrain.Machines
  alias GBrain.Memories.Memory
  alias GBrain.Machines.Machine
  alias GBrain.Repo
  alias GBrain.Infra.MachineAdapter

  @poll_attempts 30
  @poll_delay_ms 1_000

  @doc """
  Idempotent: noop if the memory already has `internal_client_id`.
  Otherwise runs the full pairing dance.
  """
  @spec ensure_paired(Memory.t()) :: :ok | {:error, term()}
  def ensure_paired(%Memory{internal_client_id: id}) when is_binary(id) and id != "", do: :ok

  def ensure_paired(%Memory{} = memory) do
    case Machines.current_machine_for(memory) do
      nil ->
        {:error, :no_machine}

      %Machine{} = machine ->
        run(memory, machine)
    end
  end

  defp run(%Memory{} = memory, %Machine{} = machine) do
    adapter = MachineAdapter.adapter()

    with {:ok, base_url, http_opts} <- GBrain.Net.TenantHTTP.for_machine(machine, :gateway),
         :ok <- wait_for_health(base_url, http_opts),
         {:ok, bootstrap_token} <- read_bootstrap_token(adapter, machine),
         {:ok, magic_url} <- issue_magic_link(base_url, http_opts, bootstrap_token),
         {:ok, nonce} <- extract_magic_link_nonce(magic_url),
         {:ok, cookie} <- consume_magic_link(base_url, http_opts, nonce),
         {:ok, %{client_id: cid, client_secret: csec}} <-
           register_client(base_url, http_opts, cookie),
         {:ok, _memory} <- persist_credentials(memory, cid, csec) do
      Logger.info("[memories.pairing] memory ##{memory.id} paired")
      :ok
    end
  end

  defp extract_magic_link_nonce(url) do
    case Regex.run(~r{/admin/auth/([0-9a-f]+)}, url) do
      [_, nonce] -> {:ok, nonce}
      _ -> {:error, {:bad_magic_link_url, url}}
    end
  end

  defp wait_for_health(base_url, http_opts, attempts \\ @poll_attempts)

  defp wait_for_health(_base_url, _http_opts, 0), do: {:error, :health_timeout}

  defp wait_for_health(base_url, http_opts, attempts) do
    case Req.get([url: "#{base_url}/health", retry: false, receive_timeout: 2_000] ++ http_opts) do
      {:ok, %Req.Response{status: 200}} ->
        :ok

      _ ->
        Process.sleep(@poll_delay_ms)
        wait_for_health(base_url, http_opts, attempts - 1)
    end
  end

  defp read_bootstrap_token(adapter, %Machine{external_id: external_id})
       when is_binary(external_id) do
    tenant_opts = adapter.per_call_opts()

    case adapter.exec(external_id, ["cat", "/data/.gbrain/serve.log"], tenant_opts) do
      {:ok, log} -> __MODULE__.extract_bootstrap_token(log)
      err -> err
    end
  end

  defp read_bootstrap_token(_adapter, _machine), do: {:error, :no_external_id}

  # Upstream banner shape (see garrytan/gbrain
  # /src/commands/serve-http.ts:993-994):
  #
  #   ║  Admin Token (paste into /admin login):              ║
  #   ║  <50 hex chars>                                      ║
  #   ║  <14 hex chars>                                      ║
  #
  # 64 hex chars total, split 50 + 14. Concatenate.
  #
  # The serve.log accumulates one banner per container restart. Each
  # restart invalidates earlier tokens, so we always want the LAST
  # banner (most recent boot). `Regex.scan` returns every match
  # left-to-right; we take the tail.
  @doc false
  def extract_bootstrap_token(log) do
    case Regex.scan(~r/Admin Token.*?\n.*?║\s+([0-9a-f]+)\s+║.*?\n.*?║\s+([0-9a-f]+)\s+║/s, log) do
      [] ->
        {:error, :bootstrap_token_not_found}

      matches ->
        [_, part1, part2] = List.last(matches)
        token = part1 <> part2

        if String.length(token) == 64,
          do: {:ok, token},
          else: {:error, {:bad_token_length, byte_size(token)}}
    end
  end

  defp issue_magic_link(base_url, http_opts, bootstrap_token) do
    opts =
      merge_headers(http_opts, [{"authorization", "Bearer #{bootstrap_token}"}]) ++
        [url: "#{base_url}/admin/api/issue-magic-link", json: %{}, receive_timeout: 5_000]

    case Req.post(opts) do
      {:ok, %Req.Response{status: 200, body: %{"url" => url}}} ->
        {:ok, url}

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:magic_link_failed, status, body}}

      {:error, reason} ->
        {:error, {:magic_link_request, reason}}
    end
  end

  defp consume_magic_link(base_url, http_opts, nonce) do
    opts =
      http_opts ++
        [
          url: "#{base_url}/admin/auth/#{nonce}",
          redirect: false,
          receive_timeout: 5_000
        ]

    case Req.get(opts) do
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

  defp register_client(base_url, http_opts, cookie) do
    opts =
      merge_headers(http_opts, [{"cookie", cookie}]) ++
        [
          url: "#{base_url}/admin/api/register-client",
          json: %{name: "mothership", scopes: "read write"},
          receive_timeout: 5_000
        ]

    case Req.post(opts) do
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

  # Merge per-call headers into the base http_opts. The base may already
  # have `:headers` (e.g., `fly-force-instance-id`); we concatenate the
  # extras so both land on the wire.
  defp merge_headers(http_opts, extra) do
    base = Keyword.get(http_opts, :headers, [])
    Keyword.put(http_opts, :headers, base ++ extra)
  end

  defp persist_credentials(%Memory{} = memory, client_id, client_secret) do
    memory
    |> Memory.internal_client_changeset(%{
      internal_client_id: client_id,
      internal_client_secret_enc: client_secret
    })
    |> Repo.update()
  end
end
